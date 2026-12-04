// The header that tells a browser to use only the secure address (src/site/policy.ts,
// docs/site.md): Strict-Transport-Security on every answer the app gives when, and only when,
// PUBLIC_BASE_URL is an https address, with the max-age HSTS_MAX_AGE_SECONDS sets, and never
// includeSubDomains or preload.

import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, SettingsError } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import {
  FORM_TOO_LARGE,
  MAX_FORM_BYTES,
  registerEveryAnswersHeaders,
  strictTransportHeader,
} from "../src/site/policy.js";
import { freshDatabase, type Harness, harness } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const YEAR = "max-age=31536000";

/** One request of each kind the brief names: what it is, and how it is asked. */
async function answers(h: Harness): Promise<{ what: string; response: Response }[]> {
  const ask = (path: string, init?: RequestInit) => h.ambaron.http.request(path, init);
  const home = await ask("/");
  // A file's address carries a hash of its bytes, so it is read from the page that links it.
  const css = /href="(\/assets\/[^"]+\.css)"/.exec(await home.clone().text())?.[1];
  if (!css) {
    throw new Error("the home page links no stylesheet");
  }
  return [
    { what: "a public page", response: home },
    { what: "a private page", response: await ask("/signin") },
    { what: "a file", response: await ask(css) },
    { what: "a 404", response: await ask("/no-such-page") },
    { what: "a redirect", response: await ask("/account") },
    {
      what: "a webhook's answer",
      response: await ask("/webhooks/stripe", { method: "POST", body: "{}" }),
    },
    { what: "the health check", response: await ask("/health") },
    { what: "the approval page", response: await ask(`/a/${"x".repeat(43)}`) },
    { what: "a HEAD", response: await ask("/", { method: "HEAD" }) },
    {
      what: "the form-size limit's own refusal",
      response: await ask("/signup", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `email=${"a".repeat(MAX_FORM_BYTES + 1)}`,
      }),
    },
  ];
}

describe("Strict-Transport-Security", () => {
  it("is on every answer, with the exact value, when the site's address is https", async () => {
    const h = harness(database);
    expect(h.ambaron.config.PUBLIC_BASE_URL).toMatch(/^https:/);
    const all = await answers(h);
    // Each is what it says it is, so the header is checked on the kind of answer named.
    const status = Object.fromEntries(all.map(({ what, response }) => [what, response.status]));
    expect(status).toEqual({
      "a public page": 200,
      "a private page": 200,
      "a file": 200,
      "a 404": 404,
      "a redirect": 303,
      "a webhook's answer": 400,
      "the health check": 200,
      "the approval page": 404,
      "a HEAD": 200,
      "the form-size limit's own refusal": 413,
    });
    const refused = all.find(({ what }) => what === "the form-size limit's own refusal");
    expect(await refused?.response.text()).toBe(FORM_TOO_LARGE);
    for (const { what, response } of all) {
      expect(response.headers.get("strict-transport-security"), what).toBe(YEAR);
    }
  });

  it("follows HSTS_MAX_AGE_SECONDS, and is never sent with includeSubDomains or preload", async () => {
    const h = harness(database, { settings: { HSTS_MAX_AGE_SECONDS: "86400" } });
    for (const { what, response } of await answers(h)) {
      const value = response.headers.get("strict-transport-security") ?? "";
      expect(value, what).toBe("max-age=86400");
      expect(value.toLowerCase(), what).not.toMatch(/includesubdomains|preload/);
    }
  });

  it("is on no answer when the site's address is plain http", async () => {
    const h = harness(database, { settings: { PUBLIC_BASE_URL: "http://localhost:3000" } });
    for (const { what, response } of await answers(h)) {
      expect(response.headers.has("strict-transport-security"), what).toBe(false);
    }
  });

  it("is on an error answer, on Hono's own raw refusal, and on an answer whose headers cannot be changed in place", async () => {
    const app = new Hono();
    registerEveryAnswersHeaders(app, { strictTransport: YEAR });
    app.onError((error, c) =>
      error instanceof HTTPException
        ? error.getResponse()
        : c.json({ error: "internal error" }, 500),
    );
    app.get("/thrown", () => {
      throw new Error("a fault in a route");
    });
    app.get("/refused", () => {
      throw new HTTPException(413, { res: new Response("too large", { status: 413 }) });
    });
    // Response.redirect gives a response whose headers are immutable, as fetch's are: setting one
    // throws, so the middleware has to copy the response before it can write the header.
    const immutable = () => Response.redirect("https://ambaron.test/elsewhere", 302);
    expect(() => immutable().headers.set("x-probe", "1")).toThrow(TypeError);
    app.get("/immutable", () => immutable());
    app.get("/health", (c) => c.json({ ok: true }));
    for (const path of ["/thrown", "/refused", "/immutable", "/health", "/nowhere"]) {
      const response = await app.request(path);
      expect(response.headers.get("strict-transport-security"), path).toBe(YEAR);
    }
    const copied = await app.request("/immutable");
    expect(copied.status).toBe(302);
    expect(copied.headers.get("location")).toBe("https://ambaron.test/elsewhere");
    // The health check keeps its own headers otherwise: it gets none of the private class's.
    const health = await app.request("/health");
    expect(health.headers.has("content-security-policy")).toBe(false);
    // Without the option, nothing changes from before.
    const plain = new Hono();
    registerEveryAnswersHeaders(plain);
    expect((await plain.request("/nowhere")).headers.has("strict-transport-security")).toBe(false);
  });

  it("is worked out from the base address alone", () => {
    expect(strictTransportHeader("https://ambaron.ai", 31_536_000)).toBe(YEAR);
    expect(strictTransportHeader("HTTPS://ambaron.ai/", 60)).toBe("max-age=60");
    expect(strictTransportHeader("https://ambaron.ai", 0)).toBe("max-age=0");
    expect(strictTransportHeader("http://localhost:3000", 31_536_000)).toBeUndefined();
  });
});

describe("HSTS_MAX_AGE_SECONDS", () => {
  const load = (values: Record<string, string>) =>
    loadConfig({ AMBARON_ENV: "test", ...values } as NodeJS.ProcessEnv);

  it("is a year unless set, and takes a whole number from 0 to two years", () => {
    expect(load({}).HSTS_MAX_AGE_SECONDS).toBe(31_536_000);
    expect(load({ HSTS_MAX_AGE_SECONDS: "0" }).HSTS_MAX_AGE_SECONDS).toBe(0);
    expect(load({ HSTS_MAX_AGE_SECONDS: "86400" }).HSTS_MAX_AGE_SECONDS).toBe(86_400);
    expect(load({ HSTS_MAX_AGE_SECONDS: "63072000" }).HSTS_MAX_AGE_SECONDS).toBe(63_072_000);
  });

  it("refuses a blank, a sign, a fraction or more than two years, by name", () => {
    for (const bad of ["", " 60", "-1", "1.5", "060", "1e3", "63072001", "100000000"]) {
      expect(() => load({ HSTS_MAX_AGE_SECONDS: bad }), bad).toThrow(
        new SettingsError("these settings are not valid: HSTS_MAX_AGE_SECONDS"),
      );
    }
  });
});
