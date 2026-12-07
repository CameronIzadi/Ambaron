// The free check in the whole app (docs/check.md): served only while CHECK is set, with the
// stand-in reader reading every document as one made-up quote, and swept by housekeeping.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { checks } from "../src/db/schema/check.js";
import { PRIVATE_CSP, PUBLIC_CSP } from "../src/site/policy.js";
import { freshDatabase, harness } from "./helpers.js";

let database: Database;

beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

describe("the free check in the app", () => {
  it("has no route while CHECK is off", async () => {
    const h = harness(database);
    expect((await h.ambaron.http.request("/check")).status).toBe(404);
  });

  it("serves the form, reads with the stand-in, and shows the code's findings", async () => {
    const h = harness(database, { settings: { CHECK: "stand-in" } });
    const form = await h.ambaron.http.request("/check");
    expect(form.status).toBe(200);
    expect(form.headers.get("content-security-policy")).toBe(PUBLIC_CSP);

    const body = new FormData();
    body.append("pictures", new File([jpeg], "page.jpg", { type: "image/jpeg" }));
    const answer = await h.ambaron.http.request("/check", {
      method: "POST",
      body,
      headers: { "sec-fetch-site": "same-origin" },
    });
    expect(answer.status).toBe(303);
    const result = await h.ambaron.http.request(answer.headers.get("location") ?? "");
    expect(result.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
    const html = await result.text();
    expect(html).toContain("From Example Motors");
    // The stand-in's two add-ons are named by code's own words.
    expect(html).toContain("kt-check__finding");
    // The Florida dealer-fee note rests on CarEdge's report, which a visitor is never told.
    expect(html).toContain("Dealer fees");
    expect(html).not.toMatch(/caredge/i);
    expect(await database.db.select().from(checks)).toHaveLength(1);
  });
});
