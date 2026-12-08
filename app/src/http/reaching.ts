// The webhooks of reaching dealers and shops by phone (docs/reaching.md, docs/voice.md): Telnyx's
// reports of texts to and from our dealer numbers, and Retell's reports of calls. In the order of
// the other webhook routes: refuse a large body, check the signature over the raw bytes before
// anything is read, then hand on. Nothing of a body is logged: the lines are fixed words.

import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Router } from "../events/router.js";
import type { DealerTextInbound } from "../reaching/provider.js";
import { TELNYX_MAX_BODY_BYTES } from "../reaching/telnyx-inbound.js";
import type { CallReport, CallReportInbound } from "../voice/provider.js";

/** The largest call report taken. Retell's carry a transcript; ours read only its analysis. */
export const CALL_REPORT_MAX_BODY_BYTES = 1024 * 1024;

export interface ReachingHttpDeps {
  /** Present while DEALER_TEXT names a provider. */
  texts?:
    | {
        inbound: DealerTextInbound;
        /** A report that one of our texts was delivered or failed for good. */
        onStatus: (input: {
          providerRef: string;
          delivery: "delivered" | "failed";
        }) => Promise<unknown>;
      }
    | undefined;
  /** Present while VOICE names a provider. */
  calls?:
    | {
        inbound: CallReportInbound;
        /** A verified report about one of our calls. Throws to have the provider send it again. */
        onReport: (report: CallReport) => Promise<unknown>;
      }
    | undefined;
  now: () => Date;
}

export function registerReachingWebhooks(app: Hono, router: Router, deps: ReachingHttpDeps): void {
  const refused = { error: "the delivery was refused" };
  if (deps.texts) {
    const texts = deps.texts;
    app.post(
      "/webhooks/dealer-text",
      bodyLimit({ maxSize: TELNYX_MAX_BODY_BYTES, onError: (c) => c.json(refused, 400) }),
      async (c) => {
        // The bytes as they came: the signature is checked over them, never over a decoding.
        const rawBody = new Uint8Array(await c.req.arrayBuffer());
        const delivery = await texts.inbound.read({
          rawBody,
          headers: c.req.raw.headers,
          now: deps.now(),
        });
        if (!delivery) {
          console.warn("dealer-text: delivery refused");
          return c.json(refused, 400);
        }
        if (delivery.kind === "ignored") {
          return c.json({ status: "ignored" });
        }
        if (delivery.kind === "status") {
          await texts.onStatus({ providerRef: delivery.providerRef, delivery: delivery.delivery });
          return c.json({ status: "received" });
        }
        // The router finds the buyer from the line the two numbers name, and from nothing in the
        // text; a repeat delivery is dropped by its id. If this throws, onError answers 500 and
        // Telnyx sends it again.
        const result = await router.ingestExternal(delivery.event);
        console.info(
          `dealer-text: text received, ${result.status}${result.status === "dropped" ? `: ${result.reason}` : ""}`,
        );
        return c.json({ status: "received" });
      },
    );
  }
  if (deps.calls) {
    const calls = deps.calls;
    app.post(
      "/webhooks/voice",
      bodyLimit({ maxSize: CALL_REPORT_MAX_BODY_BYTES, onError: (c) => c.json(refused, 400) }),
      async (c) => {
        // The bytes as they came, as the Stripe, Linq and SNS routes read theirs (src/http/app.ts):
        // a text decoding drops a byte-order mark and replaces a byte that is not UTF-8, so the
        // signature would be checked over a body other than the one Retell signed.
        const rawBody = new Uint8Array(await c.req.arrayBuffer());
        if (rawBody.byteLength > CALL_REPORT_MAX_BODY_BYTES) {
          // The check above trusts a Content-Length header when there is one.
          return c.json(refused, 400);
        }
        const report = await calls.inbound.read({
          rawBody,
          headers: c.req.raw.headers,
          now: deps.now(),
        });
        if (!report) {
          // A bad signature, an old one, or an event this app does not read: the reader cannot
          // tell us which, and says nothing of the body.
          console.warn("voice: report refused or not read");
          return c.json(refused, 400);
        }
        // Applied once by the call's id and stage (src/voice/engine.ts). If this throws, onError
        // answers 500 and the provider sends the report again.
        await calls.onReport(report);
        return c.json({ status: "received" });
      },
    );
  }
}
