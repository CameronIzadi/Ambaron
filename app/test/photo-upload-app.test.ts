// PHOTO_DELIVERY through the whole app: a text that carries cars, recorded and sent by the
// outbox through the Linq adapter, with the photos read by the app's own source. Linq, every
// photo host and every name are answered by the test: nothing reaches the network.

import { createHmac, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  PICTURE_DELETE_WORDS,
  PICTURE_UPLOAD_KEEP_HOURS,
  PICTURE_UPLOAD_RECORD_DAYS,
  pictureDeleteNote,
  picturesNotSentNote,
} from "../src/actions/outbox.js";
import { ScriptedModel } from "../src/agent/models/scripted.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import { createAmbaron } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { pictureUploads } from "../src/db/schema/live.js";
import { actions, customerIdentities, listings, messages, searches } from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import type { ResolvedAddress, SiteFetch, SiteResponse } from "../src/dealers/site-net.js";
import { deleteRows } from "../src/deletion/rows.js";
import { cleanListing } from "../src/listings/desk.js";
import { DealerPhotoSource } from "../src/listings/photo-fetch.js";
import { storeListings } from "../src/listings/store.js";
import { Vault } from "../src/secrets/vault.js";
import { freshDatabase, newPhone, replyOnce } from "./helpers.js";
import { realPhotos, visorRow } from "./listing-fixtures.js";

// Made up for these tests. None of them is a real key, secret or number.
const API_KEY = "linq-test-key-that-must-not-leak";
const SECRET = `whsec_${Buffer.alloc(32, 9).toString("base64")}`;
const OUR_NUMBER = "+15550109999";
const BASE = "https://api.linqapp.com/api/partner";
const PHOTO_HOST = "content.example-cdn.test";
// The start of every attachment id the stand-in gives; each stand-in has a series of its own, so
// that two tests never share an id in the one database.
const ATTACHMENT = "aaaaaaaa-bbbb-4ccc-";
let series = 0;
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(60).fill(7)]);

let database: Database;
const realFetch = vi.fn(() => {
  throw new Error("a test reached the real fetch");
});
beforeAll(async () => {
  database = await freshDatabase();
  vi.stubGlobal("fetch", realFetch);
});
afterEach(async () => {
  expect(realFetch).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  // Each test starts with no picture of another's waiting to be deleted.
  await systemRun(database.db, (tx) => tx.delete(pictureUploads));
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await database.close();
});

interface LinqCall {
  method: string;
  url: string;
  body: unknown;
}

/**
 * Linq as the test answers it: every upload taken, every text taken unless the test sets
 * `answers.send`, and every picture deleted unless it sets `answers.remove`. Set after the buyer
 * is made, they answer only the text under test and what follows it.
 */
function fakeLinq() {
  const answers: { send?: () => Response; remove?: (id: string) => Response } = {};
  const calls: LinqCall[] = [];
  const removed: string[] = [];
  const mine = String(++series).padStart(3, "0");
  /** The id of this stand-in's nth upload. */
  const attachment = (n: number) => `${ATTACHMENT}8${mine}-${String(n).padStart(12, "0")}`;
  let uploads = 0;
  let sent = 0;
  const fn = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    calls.push({ method, url, body });
    if (method === "POST" && url === `${BASE}/v3/attachments`) {
      uploads += 1;
      const asked = body as { content_type: string; size_bytes: number };
      return new Response(
        JSON.stringify({
          attachment_id: attachment(uploads),
          upload_url: `https://uploads.linq.test/${uploads}`,
          download_url: `https://cdn.linq.test/${uploads}.jpg`,
          http_method: "PUT",
          expires_at: "2026-12-04T12:15:00Z",
          required_headers: {
            "Content-Type": asked.content_type,
            "Content-Length": String(asked.size_bytes),
          },
        }),
        { status: 200 },
      );
    }
    if (method === "DELETE" && url.startsWith(`${BASE}/v3/attachments/`)) {
      const id = url.slice(`${BASE}/v3/attachments/`.length);
      removed.push(id);
      return answers.remove ? answers.remove(id) : new Response(null, { status: 204 });
    }
    if (method === "POST" && url === `${BASE}/v3/chats`) {
      sent += 1;
      if (answers.send) {
        return answers.send();
      }
      const id = `11111111-2222-4333-8444-${String(sent).padStart(12, "0")}`;
      return new Response(JSON.stringify({ chat: { id: "chat-1", message: { id } } }), {
        status: 201,
      });
    }
    throw new Error(`unexpected request ${method} ${url}`);
  }) as typeof fetch;
  // The PUT of a picture's bytes goes through the checked path's own lookup and transport.
  const uploadTransport = {
    lookup: async (hostname: string): Promise<readonly ResolvedAddress[]> => {
      if (hostname !== "uploads.linq.test") {
        throw new Error("ENOTFOUND");
      }
      return [{ address: "93.184.215.15", family: 4 }];
    },
    fetch: (async (url, init) => {
      calls.push({ method: init.method ?? "GET", url, body: init.body });
      return {
        status: 200,
        headers: new Headers(),
        body: { async *[Symbol.asyncIterator]() {} },
        release: async () => {},
      };
    }) satisfies SiteFetch,
  };
  return { fn, calls, removed, answers, attachment, uploadTransport };
}

/** The photo host as the test answers it: the CR-V's photos are served, the CX-5's refused. */
function photoHost() {
  const asked: string[] = [];
  const answer = (status: number, body: Uint8Array[]): SiteResponse => ({
    status,
    headers: new Headers(),
    body: {
      async *[Symbol.asyncIterator]() {
        yield* body;
      },
    },
    release: async () => {},
  });
  const fetch: SiteFetch = async (url) => {
    asked.push(url);
    return url.includes("/crv-") ? answer(200, [JPEG]) : answer(403, []);
  };
  const lookup = async (hostname: string): Promise<readonly ResolvedAddress[]> => {
    if (hostname !== PHOTO_HOST) {
      throw new Error("ENOTFOUND");
    }
    return [{ address: "93.184.215.14", family: 4 }];
  };
  return { asked, source: new DealerPhotoSource({ fetch, lookup }) };
}

let counter = 0;

/** The app on Linq with a buyer who has been greeted, a search and two stored cars. */
async function buyerWithTwoCars(photoDelivery?: "upload" | "link") {
  const linq = fakeLinq();
  const photos = photoHost();
  const clock = new ManualClock();
  const ambaron = createAmbaron(
    loadConfig({
      AMBARON_ENV: "development",
      PUBLIC_BASE_URL: "https://ambaron.test",
      SIGNUP_REQUIRED: "off",
      LINQ_API_KEY: API_KEY,
      LINQ_WEBHOOK_SECRET: SECRET,
      LINQ_FROM_NUMBER: OUR_NUMBER,
      ...(photoDelivery ? { PHOTO_DELIVERY: photoDelivery } : {}),
    } as NodeJS.ProcessEnv),
    {
      database,
      model: new ScriptedModel(replyOnce("Hello.")),
      clock,
      vault: Vault.ephemeral(),
      fetch: linq.fn,
      photoSource: photos.source,
      uploadTransport: linq.uploadTransport,
      nothingSaidLine: false,
    },
  );
  const phone = newPhone();
  await ambaron.router.ingestExternal({
    type: "message.received",
    source: "linq",
    externalId: `photo-upload-${++counter}`,
    channel: "imessage",
    from: phone,
    body: "hi",
  });
  const [identity] = await systemRun(ambaron.db, (tx) =>
    tx
      .select({ customerId: customerIdentities.customerId })
      .from(customerIdentities)
      .where(eq(customerIdentities.value, phone)),
  );
  const scope = customerScope(ambaron.db, identity?.customerId ?? "");
  const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, scope.customerId));
  const [search] = await systemRun(ambaron.db, (tx) =>
    tx
      .insert(searches)
      .values({ customerId: scope.customerId, postalCode: "33101", status: "active" })
      .returning({ id: searches.id }),
  );
  const cars = ["crv", "cx5"].map((slug) => {
    const car = cleanListing(visorRow({ photo_urls: realPhotos(6, slug) }), {
      provider: "visor",
      now: clock.now(),
      photosMinForReal: 4,
    });
    if (!car) {
      throw new Error("the fixture did not clean");
    }
    return car;
  });
  const rows = await scope.run((tx) =>
    storeListings(tx, scope.customerId, search?.id ?? "", cars, clock.now()),
  );
  // Only the cars' text is looked at from here.
  linq.calls.length = 0;
  const { action } = await scope.run((tx) =>
    ambaron.outbox.record(tx, {
      customerId: scope.customerId,
      kind: "message.send",
      idempotencyKey: `photo-upload-cars-${counter}`,
      payload: {
        conversationId,
        body: "Want a closer look?",
        cars: { items: rows.map((row) => ({ listing: row.id })) },
      },
      status: "approved",
      grant: allowMessageToCustomer(),
    }),
  );
  return { ambaron, linq, photos, scope, rows, action, clock };
}

describe("PHOTO_DELIVERY=upload through the outbox", () => {
  it("leaves the car whose photo host refused as words, keeps the other's picture, and notes why", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Left unset: with Linq's settings present the app uploads.
    const { ambaron, linq, photos, scope, rows, action } = await buyerWithTwoCars();
    const [before] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.id, action.id)),
    );
    const result = await ambaron.outbox.dispatch(scope, action.id);
    expect(result.status).toBe("sent");

    // Each car's chosen photo was read once by the app, and Linq was never given its address.
    expect(photos.asked).toHaveLength(2);
    expect(JSON.stringify(linq.calls)).not.toContain(PHOTO_HOST);
    const chats = linq.calls.filter((call) => call.url === `${BASE}/v3/chats`);
    expect(chats).toHaveLength(1);
    const parts = (chats[0] as { body: { message: { parts: { type: string; value?: string }[] } } })
      .body.message.parts;
    expect(parts.map((part) => part.type)).toEqual(["media", "text"]);
    expect(parts[0]).toEqual({ type: "media", attachment_id: linq.attachment(1) });
    expect(parts[1]?.value).toMatch(
      /^2025 Mazda CX-5[\s\S]*\n\n2025 Mazda CX-5[\s\S]*\n\nWant a closer look\?$/,
    );

    const [stored] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.id, action.id)),
    );
    const note = picturesNotSentNote([{ cause: "host_refused", host: PHOTO_HOST, status: 403 }]);
    // The host is named by its last two labels only.
    expect(note).toBe(
      "sent with pictures left out before sending, their words kept: example-cdn.test: refused by its host (HTTP 403)",
    );
    expect(stored?.error).toBe(note);
    expect(warn.mock.calls.map((args) => String(args[0]))).toEqual([
      `outbox: text ${action.id} ${note}`,
    ]);
    for (const row of rows) {
      const [car] = await scope.run((tx) =>
        tx.select().from(listings).where(eq(listings.id, row.id)),
      );
      expect(car?.status).toBe("shown");
    }

    // Nothing of a photo or its upload was written: the action's payload is as it was recorded,
    // and no stored text or action names an attachment.
    expect(stored?.payload).toEqual(before?.payload);
    const written = await scope.run(async (tx) => ({
      actions: await tx.select().from(actions).where(eq(actions.customerId, scope.customerId)),
      messages: await tx.select().from(messages).where(eq(messages.customerId, scope.customerId)),
    }));
    expect(JSON.stringify(written)).not.toContain(ATTACHMENT);
  });

  it("hands Linq each photo's address, as before, when PHOTO_DELIVERY is set to link", async () => {
    const { ambaron, linq, photos, scope, action } = await buyerWithTwoCars("link");
    expect((await ambaron.outbox.dispatch(scope, action.id)).status).toBe("sent");
    expect(photos.asked).toEqual([]);
    expect(linq.calls.map((call) => call.url)).toEqual([`${BASE}/v3/chats`]);
    const parts = (
      linq.calls[0] as { body: { message: { parts: { type: string; url?: string }[] } } }
    ).body.message.parts;
    expect(parts.map((part) => part.type)).toEqual(["media", "text", "media", "text"]);
    expect(
      parts.filter((part) => part.type === "media").map((part) => new URL(part.url ?? "").host),
    ).toEqual([PHOTO_HOST, PHOTO_HOST]);
  });
});

/** A delivery from Linq, signed as Linq signs one, to the app's own webhook route. */
async function deliver(
  ambaron: Awaited<ReturnType<typeof buyerWithTwoCars>>["ambaron"],
  clock: ManualClock,
  payload: unknown,
): Promise<Response> {
  const raw = JSON.stringify(payload);
  const id = `delivery-${++counter}`;
  const timestamp = String(Math.floor(clock.now().getTime() / 1000));
  const key = Buffer.from(SECRET.slice("whsec_".length), "base64");
  const signature = createHmac("sha256", key).update(`${id}.${timestamp}.${raw}`).digest("base64");
  return ambaron.http.request("/webhooks/linq", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${signature}`,
    },
    body: raw,
  });
}

/** The pictures written down for one text. */
async function uploadRows(ambaron: { db: Database["db"] }, actionId: string) {
  return systemRun(ambaron.db, (tx) =>
    tx.select().from(pictureUploads).where(eq(pictureUploads.actionId, actionId)),
  );
}

/** Linq's answer that refuses a text, with its code. */
const refusedText = (code: number) =>
  new Response(
    JSON.stringify({ success: false, error: { status: 400, code, message: "x", doc_url: "x" } }),
    { status: 400 },
  );

const HOUR_MINUTES = 60;
const TRACE = "0a1b2c3d4e5f60718293a4b5c6d7e8f9";

describe("a picture uploaded to Linq is deleted there, once", () => {
  it("is kept for a sent text until Linq reports it delivered, then deleted once", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { ambaron, linq, scope, action, clock } = await buyerWithTwoCars();
    expect((await ambaron.outbox.dispatch(scope, action.id)).status).toBe("sent");
    const [stored] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.id, action.id)),
    );
    const ref = stored?.providerRef ?? "";
    const [row] = await uploadRows(ambaron, action.id);
    expect(row).toMatchObject({
      attachmentId: linq.attachment(1),
      messageRef: ref,
      claimedAt: null,
      outcome: null,
    });
    expect((row?.dueAt.getTime() ?? 0) - clock.now().getTime()).toBe(
      PICTURE_UPLOAD_KEEP_HOURS * 3_600_000,
    );
    expect(linq.removed).toEqual([]);

    // A failure Linq says may still arrive deletes nothing.
    const mayArrive = { message_id: ref, code: 4006 };
    expect(
      (await deliver(ambaron, clock, { event_type: "message.failed", data: mayArrive })).status,
    ).toBe(200);
    expect(linq.removed).toEqual([]);

    const delivered = { event_type: "message.delivered", data: { id: ref, parts: [] } };
    expect((await deliver(ambaron, clock, delivered)).status).toBe(200);
    expect(linq.removed).toEqual([linq.attachment(1)]);
    expect(await uploadRows(ambaron, action.id)).toEqual([]);
    // A repeat of the report asks Linq nothing again.
    await deliver(ambaron, clock, delivered);
    expect(linq.removed).toHaveLength(1);
  });

  it("is deleted once Linq reports the text failed for good", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { ambaron, linq, scope, action, clock } = await buyerWithTwoCars();
    await ambaron.outbox.dispatch(scope, action.id);
    const [stored] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.id, action.id)),
    );
    await deliver(ambaron, clock, {
      event_type: "message.failed",
      data: { message_id: stored?.providerRef, code: 4007 },
    });
    expect(linq.removed).toEqual([linq.attachment(1)]);
    expect(await uploadRows(ambaron, action.id)).toEqual([]);
  });

  it("is deleted at once when Linq refused the text, which never went out", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ambaron, linq, scope, action } = await buyerWithTwoCars();
    linq.answers.send = () => refusedText(1002);
    expect((await ambaron.outbox.dispatch(scope, action.id)).status).toBe("failed");
    expect(linq.removed).toEqual([linq.attachment(1)]);
    expect(await uploadRows(ambaron, action.id)).toEqual([]);
  });

  it("is deleted at once when the words went alone after Linq refused the pictures", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ambaron, linq, scope, action } = await buyerWithTwoCars();
    let asked = 0;
    linq.answers.send = () =>
      ++asked === 1
        ? refusedText(1005)
        : new Response(JSON.stringify({ chat: { id: "chat-1", message: { id: randomUUID() } } }), {
            status: 201,
          });
    expect((await ambaron.outbox.dispatch(scope, action.id)).status).toBe("sent");
    expect(linq.removed).toEqual([linq.attachment(1)]);
    expect(await uploadRows(ambaron, action.id)).toEqual([]);
  });

  it("is kept when the text's outcome is not known, and deleted by housekeeping after 48 hours", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ambaron, linq, scope, action, clock } = await buyerWithTwoCars();
    linq.answers.send = () => new Response("{}", { status: 500 });
    expect((await ambaron.outbox.dispatch(scope, action.id)).status).toBe("unknown");
    const [row] = await uploadRows(ambaron, action.id);
    expect(row).toMatchObject({ attachmentId: linq.attachment(1), messageRef: null });
    expect(linq.removed).toEqual([]);

    clock.advanceMinutes((PICTURE_UPLOAD_KEEP_HOURS - 1) * HOUR_MINUTES);
    expect(await ambaron.outbox.deletePictureUploads()).toBe(0);
    expect(linq.removed).toEqual([]);
    clock.advanceMinutes(2 * HOUR_MINUTES);
    const signs: number[] = [];
    expect(await ambaron.outbox.deletePictureUploads({ onProgress: () => signs.push(1) })).toBe(1);
    expect(signs).toEqual([1]);
    expect(linq.removed).toEqual([linq.attachment(1)]);
    expect(await uploadRows(ambaron, action.id)).toEqual([]);
  });

  it("is taken as done when Linq says the attachment is gone already", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ambaron, linq, scope, action } = await buyerWithTwoCars();
    linq.answers.send = () => refusedText(1002);
    linq.answers.remove = () =>
      new Response(
        JSON.stringify({
          success: false,
          error: { status: 404, code: 2001, message: "x", doc_url: "x" },
        }),
        { status: 404 },
      );
    await ambaron.outbox.dispatch(scope, action.id);
    expect(linq.removed).toEqual([linq.attachment(1)]);
    expect(await uploadRows(ambaron, action.id)).toEqual([]);
  });

  it("records a refused deletion in fixed words, logs it, and never asks again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ambaron, linq, scope, action, clock } = await buyerWithTwoCars();
    linq.answers.send = () => refusedText(1002);
    linq.answers.remove = () =>
      new Response(
        JSON.stringify({
          success: false,
          error: { status: 401, code: 2004, message: "a key ending ...leak", doc_url: "x" },
        }),
        { status: 401, headers: { "X-Trace-ID": TRACE } },
      );
    await ambaron.outbox.dispatch(scope, action.id);
    const note = pictureDeleteNote({ outcome: "refused", status: 401, code: 2004, traceId: TRACE });
    expect(note).toBe(`${PICTURE_DELETE_WORDS.refused} (HTTP 401, code 2004, trace ${TRACE})`);
    const [row] = await uploadRows(ambaron, action.id);
    expect(row).toMatchObject({ outcome: "refused", note });
    expect(row?.claimedAt).not.toBeNull();
    expect(warn.mock.calls.map((args) => String(args[0]))).toContain(
      `outbox: picture ${linq.attachment(1)} at the texting provider: ${note}`,
    );
    // Never asked again, however many passes come.
    clock.advanceMinutes((PICTURE_UPLOAD_KEEP_HOURS + 1) * HOUR_MINUTES);
    await ambaron.outbox.deletePictureUploads();
    expect(linq.removed).toHaveLength(1);
    // Kept for the owner to read, then removed.
    clock.advanceMinutes(PICTURE_UPLOAD_RECORD_DAYS * 24 * HOUR_MINUTES);
    await ambaron.outbox.deletePictureUploads();
    expect(await uploadRows(ambaron, action.id)).toEqual([]);
    expect(linq.removed).toHaveLength(1);
  });

  it("records a deletion with no clear answer as unknown, and never asks again", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ambaron, linq, scope, action, clock } = await buyerWithTwoCars();
    linq.answers.send = () => refusedText(1002);
    linq.answers.remove = () => new Response("busy", { status: 500 });
    await ambaron.outbox.dispatch(scope, action.id);
    const [row] = await uploadRows(ambaron, action.id);
    expect(row).toMatchObject({
      outcome: "unknown",
      note: `${PICTURE_DELETE_WORDS.unknown} (HTTP 500)`,
    });
    clock.advanceMinutes((PICTURE_UPLOAD_KEEP_HOURS + 1) * HOUR_MINUTES);
    await ambaron.outbox.deletePictureUploads();
    expect(linq.removed).toHaveLength(1);
  });

  it("outlives a buyer's deletion, which makes it due, and is deleted at the next pass", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ambaron, linq, scope, action, clock } = await buyerWithTwoCars();
    await ambaron.outbox.dispatch(scope, action.id);
    const answer = await systemRun(ambaron.db, (tx) =>
      deleteRows(tx, { customerId: scope.customerId, deletionId: randomUUID(), now: clock.now() }),
    );
    expect(answer).toBe("done");
    const [row] = await uploadRows(ambaron, action.id);
    expect(row?.dueAt.getTime()).toBe(clock.now().getTime());
    expect(linq.removed).toEqual([]);
    expect(await ambaron.outbox.deletePictureUploads()).toBe(1);
    expect(linq.removed).toEqual([linq.attachment(1)]);
    expect(await uploadRows(ambaron, action.id)).toEqual([]);
  });
});
