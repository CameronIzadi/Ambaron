// The webhooks for texts to and from dealers and for calls (src/http/reaching.ts): a delivery the
// reader refuses is answered 400 with nothing handed on; a text goes to the router, a status to
// the desk, and a call's report to the voice engine. The readers here are stand-ins: their own
// signature checks are tested in reaching-telnyx-inbound and voice-retell-inbound.

import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { Router } from "../src/events/router.js";
import { registerReachingWebhooks } from "../src/http/reaching.js";
import type { DealerTextDelivery } from "../src/reaching/provider.js";
import type { CallReport } from "../src/voice/provider.js";

function app(answer: { text?: DealerTextDelivery | undefined; call?: CallReport | undefined }) {
  const ingested: unknown[] = [];
  const statuses: unknown[] = [];
  const reports: CallReport[] = [];
  const router = {
    ingestExternal: async (event: unknown) => {
      ingested.push(event);
      return { status: "accepted" };
    },
  } as unknown as Router;
  const hono = new Hono();
  registerReachingWebhooks(hono, router, {
    texts: {
      inbound: { read: async () => answer.text },
      onStatus: async (input) => statuses.push(input),
    },
    calls: {
      inbound: { read: async () => answer.call },
      onReport: async (report) => reports.push(report),
    },
    now: () => new Date("2026-12-08T15:00:00Z"),
  });
  const post = (path: string) =>
    hono.request(path, {
      method: "POST",
      body: "{}",
      headers: { "content-type": "application/json" },
    });
  return { post, ingested, statuses, reports };
}

const TEXT = {
  type: "dealer.text",
  source: "telnyx",
  externalId: "5d0c8f2e-6b5e-4a3c-9d2e-1f0a2b3c4d5e",
  to: "+13055550100",
  from: "+13055550199",
  text: "Still have it",
  media: 0,
  providerStop: false,
} as const;

describe("the dealer-text webhook", () => {
  it("refuses what the reader refuses, and hands nothing on", async () => {
    const one = app({});
    const answer = await one.post("/webhooks/dealer-text");
    expect(answer.status).toBe(400);
    expect(one.ingested).toHaveLength(0);
    expect(one.statuses).toHaveLength(0);
  });

  it("hands a dealer's text to the router and a delivery report to the desk", async () => {
    const text = app({ text: { kind: "text", event: TEXT } });
    expect((await text.post("/webhooks/dealer-text")).status).toBe(200);
    expect(text.ingested).toEqual([TEXT]);
    const status = app({
      text: { kind: "status", providerRef: "msg-1", delivery: "failed", failureCode: "40300" },
    });
    expect((await status.post("/webhooks/dealer-text")).status).toBe(200);
    expect(status.statuses).toEqual([{ providerRef: "msg-1", delivery: "failed" }]);
    const ignored = app({ text: { kind: "ignored" } });
    expect(await (await ignored.post("/webhooks/dealer-text")).json()).toEqual({
      status: "ignored",
    });
  });
});

describe("the voice webhook", () => {
  it("refuses an unread report and hands a read one to the engine", async () => {
    const refused = app({});
    expect((await refused.post("/webhooks/voice")).status).toBe(400);
    expect(refused.reports).toHaveLength(0);
    const report = {
      providerCallId: "call_1",
      callKey: "key_00001",
      stage: "ended",
    } as unknown as CallReport;
    const read = app({ call: report });
    expect((await read.post("/webhooks/voice")).status).toBe(200);
    expect(read.reports).toEqual([report]);
  });
});
