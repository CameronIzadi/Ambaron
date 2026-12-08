import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import { z } from "zod";
import type { ChatHealthRecorded } from "../alerts/store.js";
import { renderApprovalPage, renderResultPage } from "../approvals/page.js";
import type { Approvals } from "../approvals/service.js";
import type { CardApplied } from "../billing/plan-management.js";
import {
  type PassPrompt,
  readCardSetupPrompt,
  readPassPrompt,
  readStripeEvent,
  STRIPE_MAX_BODY_BYTES,
  verifyStripeSignature,
} from "../billing/stripe.js";
import type { BillingBuyer, ProviderChange } from "../billing/types.js";
import type { FakeMessaging } from "../channels/fake.js";
import { type LinqHealthReading, readLinqEvent, verifyLinqSignature } from "../channels/linq.js";
import type { Db } from "../db/client.js";
import { readSesNotice, type SendOutcome, type SesInboundOptions } from "../dealers/ses-inbound.js";
import { SNS_MAX_BODY_BYTES, type SnsVerifier } from "../dealers/sns.js";
import type { Router } from "../events/router.js";
import { InboundEvent, type PassChanged } from "../events/types.js";
import { failedPage, notFoundPage } from "../site/lost-page.js";
import { PRIVATE_CSP, registerEveryAnswersHeaders } from "../site/policy.js";
import { type AccountHttpDeps, registerAccount } from "./account.js";
import { type CheckHttpDeps, registerCheck } from "./check.js";
import { type DealerPagesDeps, registerDealerPages } from "./dealer-pages.js";
import { type DeskDeps, registerDeskRoutes } from "./desk.js";
import { registerDevViewer } from "./dev-viewer.js";
import type { HealthCheck } from "./health.js";
import { type MailPagesDeps, registerMailPages } from "./mail-pages.js";
import { type PassWaitlistHttpDeps, registerPassWaitlist } from "./pass-waitlist.js";
import { type ReachingHttpDeps, registerReachingWebhooks } from "./reaching.js";
// Step 4: the repair job's pages (docs/repair-job.md).
import { type RepairJobHttpDeps, registerRepairJobs } from "./repair-jobs.js";
import { registerSite, type SiteHttpDeps } from "./site.js";
// Step 4: owner alerts: the page behind a vehicle email's stop link.
import { registerVehicleStopPage, type VehicleStopDeps } from "./vehicle-alerts.js";
// End of step 4: owner alerts.
import { registerWaitlist, type WaitlistHttpDeps } from "./waitlist.js";

export interface HttpDeps {
  router: Router;
  approvals: Approvals;
  /**
   * Present only in development: endpoints that stand in for the providers. `messaging` is
   * left out when a real texting provider is connected, and then nobody can pose as a
   * customer here.
   */
  dev?: { messaging?: FakeMessaging | undefined } | undefined;
  /**
   * Present only when AMBARON_ENV is "development": the pages for reading conversations and
   * how each reply was reached. Unlike `dev`, it is there with Linq connected too, because
   * it only reads.
   */
  devViewer?: { db: Db } | undefined;
  /** Present only when Linq is connected: what its webhook route checks deliveries against. */
  linq?: { webhookSecret: string; ourNumber: string } | undefined;
  /**
   * Present when payments are on: the secret the payment provider's webhook route checks
   * deliveries against (Stripe's, or the stand-in's own), the name of the adapter whose ids
   * the deliveries carry, and the lookup of which buyer a delivery is about, from the stored
   * rows (docs/billing.md, rule 8).
   */
  stripe?:
    | {
        webhookSecret: string;
        provider: string;
        buyerFor: (change: ProviderChange) => Promise<BillingBuyer>;
        /**
         * The Buying Pass's event for a delivery about a checkout a stored pass names, found from
         * the checkout's id alone, or undefined when no pass names it (docs/pass.md, "The
         * webhook"). Left out, every checkout goes the way a plan's does.
         */
        passFor?: ((prompt: PassPrompt) => Promise<PassChanged | undefined>) | undefined;
        /**
         * Step 4: a delivery about a checkout or a payment a stored repair job names, found from
         * the checkout's or the payment's id alone, prompts an ask of the provider about that job
         * (docs/repair-job.md, "The payment"). True when a job names it. Left out, such a delivery
         * goes on as any other.
         */
        repairJobFor?: ((prompt: PassPrompt) => Promise<boolean>) | undefined;
        /**
         * What a delivery about a card set-up is handed to (docs/billing.md, "The webhook"): the
         * buyer its provider customer is bound to, found without marking an ask owed, and the
         * applying of the set-up's card, which asks the provider and never takes the delivery's
         * word. Left out, such a delivery is ignored as any kind that is no prompt is.
         */
        cardSetups?:
          | {
              buyerOf: (providerCustomerId: string) => Promise<string | undefined>;
              applyCard: (customerId: string, setupId: string) => Promise<CardApplied>;
            }
          | undefined;
      }
    | undefined;
  /**
   * Told when the texting provider reports, in a delivery that passed its signature check,
   * that a text it had taken did not reach the buyer. Given the provider's id for that text.
   */
  onDeliveryFailed?: ((providerRef: string) => Promise<unknown>) | undefined;
  /**
   * Told when the texting provider reports, in a delivery that passed its signature check, that a
   * text of ours was delivered or will not arrive (readLinqEvent's `settled`), with the provider's
   * id for it: the pictures it carried are then deleted at the provider.
   */
  onMessageSettled?: ((providerRef: string) => Promise<unknown>) | undefined;
  /**
   * Told the chat's health that a delivery which passed its signature check carried, whatever its
   * event type (readLinqEvent's `health`), after the delivery's event, if any, was handed to the
   * router. The app wires it to recordChatHealth (src/alerts/store.ts) and says what became of it.
   */
  onChatHealth?: ((reading: LinqHealthReading) => Promise<ChatHealthRecorded>) | undefined;
  /**
   * Present when the dealer channel is on (DEALER_EMAIL is ses or the stand-in): the check of
   * the SNS messages SES sends, the reader of what they carry, and what a bounce or a complaint
   * about one of our sends is handed to (docs/dealers.md).
   */
  dealerEmail?:
    | {
        verifier: SnsVerifier;
        inbound: SesInboundOptions;
        onOutcome: (outcome: SendOutcome) => Promise<unknown>;
      }
    | undefined;
  /** The website: the home and pricing pages, signing up, signing in and the buyer's settings. */
  account?: AccountHttpDeps | undefined;
  /** Telnyx's and Retell's webhooks for texts and calls (docs/reaching.md, docs/voice.md). */
  reaching?: ReachingHttpDeps | undefined;
  /** The Desk link's pages, where a dealership types its quote (docs/desk.md). */
  desk?: DeskDeps | undefined;
  /** The waitlist's state form and invitation links (docs/signup-cap.md). */
  waitlist?: WaitlistHttpDeps | undefined;
  /**
   * The Buying Pass's waitlist from the website (docs/pass-waitlist.md). Served only with the
   * account pages, whose session it reads.
   */
  passWaitlist?: PassWaitlistHttpDeps | undefined;
  /** The pages behind a dealer's invite and confirmation links (docs/dealers.md), bound to the app. */
  dealerPages?: DealerPagesDeps | undefined;
  /**
   * The pages behind the links in an email to a customer (docs/alerts.md, "Alerts by email"),
   * bound to the app. Served with the account pages.
   */
  mailPages?: MailPagesDeps | undefined;
  // Step 4: owner alerts.
  /**
   * The page behind a vehicle email's stop link (docs/owner-alerts.md, "The stop link"), bound to
   * the app. Served with the account pages.
   */
  vehicleStop?: VehicleStopDeps | undefined;
  // End of step 4: owner alerts.
  /** The free check's pages (docs/check.md). Present only while CHECK is set. */
  check?: CheckHttpDeps | undefined;
  /** Step 4: the repair job's offer and page (docs/repair-job.md). Present only while REPAIR_JOB is set. */
  repairJobs?: RepairJobHttpDeps | undefined;
  /** The app's clock. Defaults to the system's. */
  now?: (() => Date) | undefined;
  /** The settings the pricing and policy pages state. Left out, they state the defaults. */
  siteSettings?: SiteHttpDeps["settings"];
  /** Whether this process can reach its database, for GET /health (src/http/health.ts). */
  health: HealthCheck;
  /**
   * The Strict-Transport-Security value every answer carries (strictTransportHeader in
   * src/site/policy.ts): present only when the site's address is https. Left out, none is sent.
   */
  strictTransport?: string | undefined;
}

const LINQ_MAX_BODY_BYTES = 1024 * 1024;

const DevText = z.object({
  from: z.string(),
  body: z.string(),
  channel: z.enum(["imessage", "sms"]).optional(),
  externalId: z.string().optional(),
});

const DevOutsideReport = z.object({
  customerId: z.string(),
  source: z.string().optional(),
  summary: z.string(),
  externalId: z.string().optional(),
});

/**
 * The headers of every answer under /a/, the approval page behind a buyer's token: a payment's
 * approval, and the plan of first emails to dealers (docs/pass.md, "The plan and the one
 * approval"). The page is a private page of the site: the site's own stylesheets, pictures and
 * fonts, one form that posts to its own address, and no script. Its policy is the private class's
 * own, and it adds the older frame header.
 */
export const APPROVAL_PAGE_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": PRIVATE_CSP,
} as const;

/** Whether an Accept header names HTML with a weight above zero ("text/html;q=0" refuses it). */
function acceptsHtml(accept: string | undefined): boolean {
  return (accept ?? "").split(",").some((part) => {
    const [type, ...params] = part.split(";").map((piece) => piece.trim().toLowerCase());
    if (type !== "text/html") {
      return false;
    }
    const weight = params.find((param) => param.startsWith("q="));
    return weight === undefined || Number(weight.slice(2)) > 0;
  });
}

/** Whether a request's body is a form as a browser posts one. */
function postsForm(contentType: string | undefined): boolean {
  const type = (contentType ?? "").split(";")[0]?.trim().toLowerCase();
  return type === "application/x-www-form-urlencoded" || type === "multipart/form-data";
}

/**
 * Whether a request that reached no page, or whose page failed, is a browser's for a page: one of
 * `methods`, with an Accept header that names HTML and does not weigh it at zero, a POST only when
 * its body is a form, and not for a path whose callers are machines (the host's check, a
 * provider's webhook, the queue's endpoint). Those, a POST of anything but a form, and every
 * caller that names no HTML, keep the plain answers they always had.
 */
function asksForPage(c: Context, methods: readonly string[]): boolean {
  const path = c.req.path;
  if (path === "/health" || path.startsWith("/webhooks/") || path.startsWith("/api/")) {
    return false;
  }
  if (!methods.includes(c.req.method) || !acceptsHtml(c.req.header("accept"))) {
    return false;
  }
  return c.req.method !== "POST" || postsForm(c.req.header("content-type"));
}

/**
 * The private class's two headers, written on the answer to a failure or to an address that is not
 * a page. A public path's own registration has by then prepared the public class's (a script
 * allowed, and no word on caching), and the answer would leave with them.
 */
function asPrivateAnswer(c: Context): void {
  const path = c.req.path;
  if (path === "/health" || path.startsWith("/webhooks/") || path.startsWith("/api/")) {
    return;
  }
  c.header("Content-Security-Policy", PRIVATE_CSP);
  c.header("Cache-Control", "no-store");
}

export function createHttpApp(deps: HttpDeps): Hono {
  const app = new Hono();

  // First, so it runs around every route, and around the error and not-found answers too: every
  // answer but the webhooks' and the health check's leaves with the private class's headers
  // unless its route set the public class's (src/site/policy.ts). Every answer, those included,
  // carries Strict-Transport-Security when the site is served at an https address.
  registerEveryAnswersHeaders(app, { strictTransport: deps.strictTransport });

  // The two pages a browser gets when its request reached no page or its page failed. Both are
  // fixed words. Built here once, so a missing file of theirs stops the start and not a visitor's
  // request.
  const notFound = notFoundPage();
  const failed = failedPage();

  // One place for every failure in a handler. An error from the database carries the row
  // it was writing, which can be the buyer's text and number, and a path can hold an approval
  // token. So the log gets the method, the route as it was registered and the error's
  // class, and never the error's words, its cause, its stack or the path as requested. The
  // answer holds none of it either: the site's fixed page for a browser, fixed JSON for the rest.
  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      // Hono's own refusals, such as a body over the limit, carry their fixed answer.
      return error.getResponse();
    }
    const kind = error instanceof Error ? error.constructor.name : typeof error;
    console.error(
      `http: ${c.req.method} ${routePath(c, -1)} failed (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`,
    );
    asPrivateAnswer(c);
    return asksForPage(c, ["GET", "HEAD", "POST"])
      ? c.html(failed, 500)
      : c.json({ error: "internal error" }, 500);
  });

  // An address nobody registered. A browser gets the site's page; anything else gets the plain
  // words it always got. Either way the status is 404 and nothing of the request is in the answer.
  app.notFound((c) =>
    asksForPage(c, ["GET", "HEAD"]) ? c.html(notFound, 404) : c.text("404 Not Found", 404),
  );

  // The host's check (src/http/health.ts). Never kept by anything between: a kept healthy
  // answer would hide a database that has gone.
  app.get("/health", async (c) => {
    const healthy = await deps.health();
    c.header("Cache-Control", "no-store");
    return c.json({ ok: healthy }, healthy ? 200 : 503);
  });

  // Every answer under /a/ is a page behind a buyer's own token, and the website's header layer
  // leaves this path to itself (keepsItsOwnHeaders in src/site/policy.ts). So its headers are set
  // here, for the page, the tap's answer and every refusal alike: never kept, no referrer (the
  // token is in the address), no script, no frame, and a form only to this site.
  app.use("/a/*", async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(APPROVAL_PAGE_HEADERS)) {
      c.res.headers.set(name, value);
    }
  });

  // The approval page. Code builds it from the stored approval.
  app.get("/a/:token", async (c) => {
    const view = await deps.approvals.view(c.req.param("token"));
    if (!view) {
      return c.html(renderResultPage("not_found"), 404);
    }
    return c.html(renderApprovalPage(view));
  });

  // The tap. It releases the one stored action and nothing else.
  app.post("/a/:token", async (c) => {
    const result = await deps.approvals.redeem(c.req.param("token"));
    if (result.ok || result.reason === "used") {
      // Queue the release. On a second tap this is a repeat and is dropped, unless the
      // first tap's queueing was lost to a crash, in which case this is what recovers it.
      await deps.router.ingest({
        type: "approval.granted",
        source: "approval",
        externalId: result.approvalId,
        customerId: result.customerId,
        actionId: result.actionId,
      });
    }
    if (!result.ok) {
      const status = result.reason === "not_found" ? 404 : 409;
      return c.html(renderResultPage(result.reason, result.kind), status);
    }
    return c.html(renderResultPage("approved", result.kind));
  });

  // Provider webhooks, one route per provider. Each checks the provider's signature before
  // it calls router.ingestExternal: the router trusts the sender's number it is given.
  // Texting through Linq is here; the dealer channel's email is further down.
  if (deps.linq) {
    const linq = deps.linq;
    const now = deps.now ?? (() => new Date());

    app.post(
      "/webhooks/linq",
      // Turned away before any work is spent hashing it. Linq's payloads are a few kilobytes.
      bodyLimit({ maxSize: LINQ_MAX_BODY_BYTES }),
      async (c) => {
        const body = new Uint8Array(await c.req.arrayBuffer());
        if (body.byteLength > LINQ_MAX_BODY_BYTES) {
          // The check above trusts a Content-Length header when there is one.
          return c.json({ error: "the body is too large" }, 413);
        }
        const verified = verifyLinqSignature({
          secret: linq.webhookSecret,
          id: c.req.header("webhook-id"),
          timestamp: c.req.header("webhook-timestamp"),
          signature: c.req.header("webhook-signature"),
          body,
          now: now(),
        });
        if (!verified.ok) {
          // One fixed answer, so a caller cannot learn which check it failed. Nothing from
          // an unverified body is parsed, logged or stored. The reason is our own fixed
          // words, kept in our log so that a wrong secret can be told from a quiet line.
          console.warn(`linq: webhook refused: ${verified.reason}`);
          return c.json({ error: "unauthorized" }, 401);
        }

        let payload: unknown;
        try {
          payload = JSON.parse(Buffer.from(body).toString("utf8"));
        } catch {
          return c.json({ error: "the body is not JSON" }, 400);
        }
        const read = readLinqEvent(payload, { ourNumber: linq.ourNumber, now: now() });
        // The chat's health, recorded after the delivery's own event has been handed over. A
        // failure is logged in fixed words and answered as the delivery would be otherwise: the
        // next delivery or send carries a newer reading, and a retry by Linq would hand the
        // router a duplicate for nothing. The status is one of four fixed words.
        const recordHealth = async () => {
          if (!read.health || !deps.onChatHealth) {
            return;
          }
          try {
            const result = await deps.onChatHealth(read.health);
            console.info(`linq: chat health ${read.health.status}: ${result}`);
          } catch {
            console.warn(`linq: chat health ${read.health.status} could not be recorded`);
          }
        };

        if (read.kind === "ignored") {
          if (read.failed) {
            // Linq accepted a text and then could not deliver it. The action stays recorded
            // as sent, because it did go out. That it did not arrive is recorded beside
            // it, so that nothing goes on resting on a text the buyer never got. If this throws,
            // onError answers 500 and Linq sends the report again.
            console.warn(
              `linq: message.failed for message ${read.failed.messageId}, code ${read.failed.code}`,
            );
            await deps.onDeliveryFailed?.(read.failed.messageId);
          }
          if (read.settled && deps.onMessageSettled) {
            // The pictures the text carried are deleted at Linq. If this fails, the delivery is
            // still acknowledged: housekeeping deletes them when their 48 hours are up.
            try {
              await deps.onMessageSettled(read.settled);
            } catch {
              console.warn("linq: the pictures of a settled text were left to housekeeping");
            }
          }
          await recordHealth();
          // Acknowledged, so that Linq does not send it again. The reason is fixed words.
          console.info(`linq: event ignored: ${read.reason}`);
          return c.json({ status: "ignored" });
        }
        if (read.kind === "unreadable") {
          // An error answer makes Linq retry for its 30 minutes and shows the failure on
          // Linq's side. A 200 here would make the buyer's message vanish in silence.
          console.error(`linq: could not read event ${read.eventId}: ${read.reason}`);
          return c.json({ error: "the event could not be read" }, 500);
        }
        // If this throws, onError answers 500 and Linq retries. The router's dedupe key
        // drops the repeat if the first try was stored after all.
        const result = await deps.router.ingestExternal(read.event);
        // After the router has the buyer's text. With the in-process queue its run, which stores
        // the message, has happened by now; with the server's pool it may not have (docs/alerts.md,
        // "Pacing", says why that changes nothing a buyer would notice).
        await recordHealth();
        console.info(
          `linq: text received, ${result.status}${result.status === "dropped" ? `: ${result.reason}` : ""}`,
        );
        // Linq is told the outcome and not our ids.
        return c.json(
          result.status === "dropped"
            ? { status: result.status, reason: result.reason }
            : { status: result.status },
        );
      },
    );
  }

  // The payment provider's deliveries (docs/billing.md, rule 6), in the order of Linq's route.
  // Every delivery that fails a check gets the same 400 and reaches nothing.
  if (deps.stripe) {
    const stripe = deps.stripe;
    const now = deps.now ?? (() => new Date());
    const refused = { error: "the delivery was refused" };

    app.post(
      "/webhooks/stripe",
      // Turned away before any work is spent hashing it. Stripe's events are a few kilobytes.
      bodyLimit({ maxSize: STRIPE_MAX_BODY_BYTES, onError: (c) => c.json(refused, 400) }),
      async (c) => {
        const body = new Uint8Array(await c.req.arrayBuffer());
        if (body.byteLength > STRIPE_MAX_BODY_BYTES) {
          // The check above trusts a Content-Length header when there is one.
          return c.json(refused, 400);
        }
        const verified = verifyStripeSignature({
          secret: stripe.webhookSecret,
          header: c.req.header("stripe-signature"),
          body,
          now: now(),
        });
        if (!verified.ok) {
          // Nothing from an unverified body is parsed, logged or stored. The reason is our own
          // fixed words, kept in our log so that a wrong secret can be told from a quiet line.
          console.warn(`stripe: webhook refused: ${verified.reason}`);
          return c.json(refused, 400);
        }

        let payload: unknown;
        try {
          payload = JSON.parse(Buffer.from(body).toString("utf8"));
        } catch {
          return c.json(refused, 400);
        }
        // A checkout a stored pass names is the pass's, and raises its event alone: not also a
        // plan's. Found by the checkout's id and nothing else in the delivery; a refund, a charge
        // refunded and a dispute by the payment's id alone, when a stored pass was paid with that
        // payment. Any other delivery goes on below, as it always did.
        const passPrompt = stripe.passFor ? readPassPrompt(payload) : undefined;
        if (passPrompt && stripe.passFor) {
          const passEvent = await stripe.passFor(passPrompt);
          if (passEvent) {
            // If this throws, onError answers 500 and Stripe retries; the router's dedupe key
            // drops the repeat if the first try was stored after all.
            const result = await deps.router.ingest(passEvent);
            console.info(
              `stripe: pass event ${result.status}${result.status === "dropped" ? `: ${result.reason}` : ""}`,
            );
            return c.json({ status: result.status === "dropped" ? "ignored" : "received" });
          }
        }
        // Step 4: a checkout or a payment a stored repair job names is the job's alone, and only
        // prompts an ask of the provider: nothing in the delivery is applied.
        if (stripe.repairJobFor) {
          const jobPrompt = readPassPrompt(payload);
          if (jobPrompt && (await stripe.repairJobFor(jobPrompt))) {
            console.info("stripe: repair job asked");
            return c.json({ status: "received" });
          }
        }
        // A card set-up that succeeded: the backstop for a browser that closed after Stripe took
        // the card and before the card page's form came back. Applied by code at once, with no
        // event for the router and no run: what it is comes from asking Stripe, never from here.
        const cardPrompt = stripe.cardSetups ? readCardSetupPrompt(payload) : undefined;
        if (cardPrompt && stripe.cardSetups) {
          if (cardPrompt.kind === "unreadable") {
            console.error(`stripe: could not read an event: ${cardPrompt.reason}`);
            return c.json({ error: "the event could not be read" }, 500);
          }
          if (cardPrompt.kind === "nobody") {
            console.info("stripe: card set-up ignored: it names no provider customer");
            return c.json({ status: "ignored" });
          }
          const buyer = await stripe.cardSetups.buyerOf(cardPrompt.providerCustomerId);
          if (!buyer) {
            // Fixed words and no ids, as for a plan's delivery about nobody.
            console.info(
              "stripe: card set-up ignored: no buyer of ours is bound to its provider customer",
            );
            return c.json({ status: "ignored" });
          }
          const applied = await stripe.cardSetups.applyCard(buyer, cardPrompt.setupId);
          if (applied === "not_confirmed") {
            // Stripe sends it again on an error answer, which is how it is asked again.
            console.warn(
              "stripe: a card set-up could not be applied now, so it is to be sent again",
            );
            return c.json({ error: "the card set-up could not be applied now" }, 500);
          }
          console.info(`stripe: card set-up ${applied}`);
          return c.json({ status: applied === "changed" ? "received" : "ignored" });
        }
        const read = readStripeEvent(payload, stripe.provider);
        if (read.kind === "ignored") {
          // Acknowledged, so that Stripe does not send it again. The reason is fixed words.
          console.info(`stripe: event ignored: ${read.reason}`);
          return c.json({ status: "ignored" });
        }
        if (read.kind === "unreadable") {
          // An error answer makes Stripe send it again and shows the failure on its side. A
          // 200 here would lose a buyer's payment in silence.
          console.error(`stripe: could not read an event: ${read.reason}`);
          return c.json({ error: "the event could not be read" }, 500);
        }
        // Which buyer it is about comes from the stored binding, before the event is raised,
        // so the event the router stores names that buyer and no other.
        const found = await stripe.buyerFor(read.change);
        if (found.kind !== "buyer") {
          // Acknowledged: sent again it would be refused again. Fixed words and no ids. A
          // delivery for a provider customer bound to nobody is one our checkouts never made.
          const say = found.kind === "refused" ? console.warn : console.info;
          say(`stripe: plan event ${found.kind}: ${found.reason}`);
          return c.json({ status: "ignored" });
        }
        // Our own code's event now, from a delivery whose signature was checked. If this
        // throws, onError answers 500 and Stripe retries; the router's dedupe key drops the
        // repeat if the first try was stored after all. A delivery that names no customer of
        // ours, or one being deleted, is dropped with nothing stored and changes nothing.
        const result = await deps.router.ingest(found.event);
        console.info(
          `stripe: plan event ${result.status}${result.status === "dropped" ? `: ${result.reason}` : ""}`,
        );
        return c.json({ status: result.status === "dropped" ? "ignored" : "received" });
      },
    );
  }

  // The dealer channel's mail, as SES posts it through SNS (docs/dealers.md), in the order of the
  // other routes: refuse a large body, check, read, then hand each email to the router. The one
  // difference: SNS signs some of the message's fields and not the raw bytes, so the check
  // (src/dealers/sns.ts) parses the JSON first and reads only the fields it covers.
  if (deps.dealerEmail) {
    const dealer = deps.dealerEmail;
    const refused = { error: "the delivery was refused" };

    app.post(
      "/webhooks/dealer-email",
      bodyLimit({ maxSize: SNS_MAX_BODY_BYTES, onError: (c) => c.json(refused, 400) }),
      async (c) => {
        const body = new Uint8Array(await c.req.arrayBuffer());
        if (body.byteLength > SNS_MAX_BODY_BYTES) {
          // The check above trusts a Content-Length header when there is one.
          return c.json(refused, 400);
        }
        const checked = await dealer.verifier.check(body);
        if (!checked.ok) {
          // One fixed answer, and nothing of the body read, logged or stored. The reason is our
          // own fixed words, so a wrong topic can be told from a quiet channel.
          console.warn(`dealer-email: delivery refused: ${checked.reason}`);
          return c.json(refused, 400);
        }
        const message = checked.message;
        if (message.type === "SubscriptionConfirmation") {
          // Confirmed only now that its signature and topic have passed, and only on SNS's host.
          const confirmed = await dealer.verifier.confirm(message);
          if (confirmed === "retry") {
            // SNS did not answer the GET in time or failed: an error answer makes it send the
            // confirmation again.
            console.warn("dealer-email: subscription not confirmed yet: SNS did not answer");
            return c.json({ error: "the subscription could not be confirmed yet" }, 503);
          }
          console.info(
            `dealer-email: subscription ${confirmed === "confirmed" ? "confirmed" : "not confirmed"}`,
          );
          return c.json({ status: confirmed === "confirmed" ? "confirmed" : "not_confirmed" });
        }
        if (message.type !== "Notification") {
          // An UnsubscribeConfirmation: nothing to do but say so.
          console.warn("dealer-email: SNS reports the subscription was ended");
          return c.json({ status: "ignored" });
        }
        let notice: Awaited<ReturnType<typeof readSesNotice>>;
        try {
          notice = await readSesNotice(dealer.inbound, message.topicArn, message.message);
        } catch {
          // The stored mail could not be read. An error answer makes SNS try again within its
          // hour; the error's own words are not logged.
          console.error("dealer-email: a received mail could not be read from where SES stored it");
          return c.json({ error: "the mail could not be read" }, 500);
        }
        if (notice.kind === "unreadable") {
          console.error(`dealer-email: could not read a notification: ${notice.reason}`);
          return c.json({ error: "the notification could not be read" }, 500);
        }
        if (notice.kind === "dropped" || notice.kind === "ignored") {
          // Acknowledged, so that SNS does not send it again. The reason is fixed words.
          console.info(`dealer-email: ${notice.kind}: ${notice.reason}`);
          return c.json({ status: "ignored" });
        }
        if (notice.kind === "outcome") {
          // Recorded on the stored email. If this throws, onError answers 500 and SNS retries.
          await dealer.onOutcome(notice.outcome);
          console.info(`dealer-email: a ${notice.outcome.kind} about one of our sends`);
          return c.json({ status: "received" });
        }
        // One event for each of our addresses. If one throws, onError answers 500 and SNS
        // retries; the router's dedupe key drops what was stored the first time.
        for (const event of notice.events) {
          const result = await deps.router.ingestExternal(event);
          console.info(
            `dealer-email: mail received, ${result.status}${result.status === "dropped" ? `: ${result.reason}` : ""}`,
          );
        }
        return c.json({ status: "received" });
      },
    );
  }

  // Texts to and from dealers, and calls (src/http/reaching.ts): each checks its own signature.
  if (deps.reaching) {
    registerReachingWebhooks(app, deps.router, deps.reaching);
  }

  if (deps.dev?.messaging) {
    // Pretend a customer sent a text. Anyone who can reach this can pose as any customer,
    // so it exists only in development with the texting stand-in, and the server then
    // listens on localhost.
    app.post("/dev/text", async (c) => {
      const input = DevText.safeParse(await c.req.json().catch(() => undefined));
      if (!input.success) {
        return c.json({ error: "send JSON with from and body" }, 400);
      }
      const result = await deps.router.ingestExternal({
        type: "message.received",
        source: "dev",
        externalId:
          input.data.externalId ?? `dev-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        channel: input.data.channel ?? "imessage",
        from: input.data.from,
        body: input.data.body,
        // The stand-in plays the provider, which says when every text was sent (`sent_at`).
        sentAt: (deps.now ?? (() => new Date()))().toISOString(),
      });
      // The stand-in plays the provider, which lifts its own opt-out block on any text that is
      // not an opt-out keyword. Once for each message: only after the router took it as a new
      // delivery, so a replayed id does not lift it again. The development server's worker pool
      // runs the event after this returns, so the run's sends see the block as the buyer's
      // message left it.
      if (result.status === "accepted" || result.status === "turned_away") {
        deps.dev?.messaging?.heard(input.data.from, input.data.body);
      }
      return c.json(result);
    });
  }

  if (deps.dev) {
    const dev = deps.dev;

    // Pretend a report about a customer came in from outside. Our own code raises such an
    // event, so this goes through the router's own door and not the webhooks' one.
    app.post("/dev/outside-report", async (c) => {
      const input = DevOutsideReport.safeParse(await c.req.json().catch(() => undefined));
      if (!input.success) {
        return c.json({ error: "send JSON with customerId and summary" }, 400);
      }
      const event = InboundEvent.safeParse({
        type: "outside.report",
        source: input.data.source ?? "dev",
        externalId:
          input.data.externalId ?? `dev-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        customerId: input.data.customerId,
        summary: input.data.summary,
      });
      if (!event.success) {
        return c.json({ error: "send JSON with customerId and summary" }, 400);
      }
      return c.json(await deps.router.ingest(event.data));
    });

    // See what the stand-in providers were asked to send.
    app.get("/dev/outbox", (c) =>
      c.json({
        // Texts sent through a real provider are not held here.
        texts: (dev.messaging?.sent ?? []).map((entry) => entry.message),
      }),
    );
  }

  if (deps.devViewer) {
    registerDevViewer(app, deps.devViewer.db);
  }

  if (deps.account) {
    // The public pages and the site's files, then the private pages, which share the stylesheets.
    registerSite(app, {
      baseUrl: deps.account.baseUrl,
      now: deps.now,
      settings: deps.siteSettings,
    });
    registerAccount(app, deps.account);
    if (deps.passWaitlist) {
      // Behind the same session as the account pages, read the same way.
      registerPassWaitlist(app, { ...deps.passWaitlist, site: deps.account });
    }
    if (deps.dealerPages) {
      registerDealerPages(app, { ...deps.dealerPages, baseUrl: deps.account.baseUrl });
    }
    if (deps.desk) {
      registerDeskRoutes(app, { ...deps.desk, baseUrl: deps.account.baseUrl });
    }
    if (deps.mailPages) {
      registerMailPages(app, { ...deps.mailPages, baseUrl: deps.account.baseUrl });
    }
    // Step 4: owner alerts.
    if (deps.vehicleStop) {
      registerVehicleStopPage(app, { ...deps.vehicleStop, baseUrl: deps.account.baseUrl });
    }
    // End of step 4: owner alerts.
    if (deps.check) {
      registerCheck(app, deps.check);
    }
    // Step 4: the repair job's pages.
    if (deps.repairJobs) {
      registerRepairJobs(app, deps.repairJobs);
    }
  }
  if (deps.waitlist) {
    registerWaitlist(app, deps.waitlist);
  }

  return app;
}
