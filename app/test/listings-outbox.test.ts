// A text that carries cars (docs/listings.md, rules 3 and 9, "The card"): it names stored rows,
// and the outbox writes each car's photo and card from its row when the text is sent, marks
// the cars shown in the step that records the text as sent, and leaves them as they were when
// the text fails or cannot be confirmed.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  carParts,
  inCarOrder,
  PICTURES_LEFT_OUT,
  picturesLeftOutNote,
} from "../src/actions/outbox.js";
import { MessagePayload } from "../src/actions/payloads.js";
import type { ModelRequest } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import { LINK_REMOVED } from "../src/agent/reply-addresses.js";
import { FIRST_TEXT_ADDRESS_ERROR, toolsFor } from "../src/agent/tools.js";
import { readsAsWebAddress } from "../src/alerts/wording.js";
import { WITHOUT_PICTURES_KEY_SUFFIX } from "../src/channels/pictures.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { actions, listings, messages, searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { cleanListing } from "../src/listings/desk.js";
import { storeListings } from "../src/listings/store.js";
import type { CleanListing } from "../src/listings/types.js";
import { NO_PHOTOS_LINE } from "../src/listings/wording.js";
import {
  byBuyerText,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  replyOnce,
  type Turn,
  toolOutputs,
} from "./helpers.js";
import { DOT, realPhotos, visorRow } from "./listing-fixtures.js";

/** A provider's id for a refused request, in the form of a W3C trace id. Made up. */
const TRACE = "2eff5df5c6f688733c007523c4d61cd9";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

function clean(over: Record<string, unknown> = {}, now = new Date()): CleanListing {
  const car = cleanListing(visorRow(over), { provider: "visor", now, photosMinForReal: 4 });
  if (!car) {
    throw new Error("the fixture did not clean");
  }
  return car;
}

/** A buyer whose thread already holds a text of ours, with a search and stored cars. */
async function buyerWithCars(
  h: Harness,
  cars: Record<string, unknown>[],
  options: { greeted?: boolean } = {},
) {
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, scope.customerId));
  if (options.greeted === false) {
    expect(h.messaging.bodies(phone)).toEqual([]);
  }
  // A running search, written as the owner role: a run stores a search as pending, and only
  // the step that records its read-back as sent makes it active.
  const [search] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(searches)
      .values({ customerId: scope.customerId, postalCode: "33101", status: "active" })
      .returning({ id: searches.id }),
  );
  const rows = await scope.run((tx) =>
    storeListings(
      tx,
      scope.customerId,
      search?.id ?? "",
      cars.map((over) => clean(over, h.clock.now())),
      h.clock.now(),
    ),
  );
  return { phone, scope, conversationId, rows };
}

async function sendCars(
  h: Harness,
  scope: Scope,
  conversationId: string,
  cars: MessagePayload["cars"],
  body = "Want a closer look at any of these?",
  key = `cars-${Math.random()}`,
) {
  const { action } = await scope.run((tx) =>
    h.ambaron.outbox.record(tx, {
      customerId: scope.customerId,
      kind: "message.send",
      idempotencyKey: key,
      payload: { conversationId, body, cars },
      status: "approved",
      grant: allowMessageToCustomer(),
    }),
  );
  return { action, result: await h.ambaron.outbox.dispatch(scope, action.id) };
}

const statusOf = async (scope: Scope, id: string) =>
  (await scope.run((tx) => tx.select().from(listings).where(eq(listings.id, id))))[0];

describe("the parts of a text that carries cars", () => {
  it("never puts two text parts in a row: two cars with no photo make one text part", () => {
    expect(
      carParts(
        [
          { photo: null, text: "car one" },
          { photo: null, text: "car two" },
        ],
        "closing words",
      ),
    ).toEqual([{ type: "text", value: "car one\n\ncar two\n\nclosing words" }]);
  });

  it("puts the closing words in the last card's text part", () => {
    expect(carParts([{ photo: "https://p.test/1.jpg", text: "car one" }], "closing words")).toEqual(
      [
        { type: "media", url: "https://p.test/1.jpg" },
        { type: "text", value: "car one\n\nclosing words" },
      ],
    );
  });

  it("alternates photo and words for cars that have photos", () => {
    const parts = carParts(
      [
        { photo: "https://p.test/1.jpg", text: "one" },
        { photo: null, text: "two" },
        { photo: "https://p.test/3.jpg", text: "three" },
      ],
      "end",
    );
    expect(parts).toEqual([
      { type: "media", url: "https://p.test/1.jpg" },
      { type: "text", value: "one\n\ntwo" },
      { type: "media", url: "https://p.test/3.jpg" },
      { type: "text", value: "three\n\nend" },
    ]);
    for (let i = 1; i < parts.length; i += 1) {
      expect(parts[i]?.type === "text" && parts[i - 1]?.type === "text").toBe(false);
    }
  });

  it("puts the words first when asked, then each car's photo before its card", () => {
    const parts = carParts(
      [
        { photo: "https://p.test/1.jpg", text: "one" },
        { photo: null, text: "two" },
        { photo: "https://p.test/3.jpg", text: "three" },
      ],
      "opening words",
      true,
    );
    expect(parts).toEqual([
      { type: "text", value: "opening words" },
      { type: "media", url: "https://p.test/1.jpg" },
      { type: "text", value: "one\n\ntwo" },
      { type: "media", url: "https://p.test/3.jpg" },
      { type: "text", value: "three" },
    ]);
    // A first car with no photo joins the words' own part: never two text parts in a row.
    expect(carParts([{ photo: null, text: "one" }], "opening words", true)).toEqual([
      { type: "text", value: "opening words\n\none" },
    ]);
    expect(inCarOrder([{ text: "one" }, { text: "two" }], "words", true)).toBe(
      "words\n\none\n\ntwo",
    );
    expect(inCarOrder([{ text: "one" }, { text: "two" }], "words")).toBe("one\n\ntwo\n\nwords");
  });

  it("refuses more than 100 parts", () => {
    const many = Array.from({ length: 51 }, (_, i) => ({
      photo: `https://p.test/${i}.jpg`,
      text: `car ${i}`,
    }));
    expect(() => carParts(many, "end")).toThrow("more parts");
    expect(carParts(many.slice(0, 50), "end")).toHaveLength(100);
  });

  it("names cars by row id only, at most ten, each once", () => {
    const id = "0b0f6c1e-6f0e-4d0a-9d57-2f5a3c1b7e11";
    const base = { conversationId: id, body: "x" };
    expect(MessagePayload.safeParse({ ...base, cars: { items: [{ listing: id }] } }).success).toBe(
      true,
    );
    for (const cars of [
      { items: [] },
      { items: [{ listing: "https://evil.test/a.jpg" }] },
      { items: [{ listing: id }, { listing: id }] },
      { items: Array.from({ length: 11 }, () => ({ listing: id })) },
    ]) {
      expect(MessagePayload.safeParse({ ...base, cars }).success).toBe(false);
    }
  });
});

describe("a photo reaches the buyer only from a stored car", () => {
  it("is offered to no run as an argument: no tool takes an address, a photo or a picture", () => {
    for (const trust of ["customer", "third_party", "system", "alert"] as const) {
      for (const spec of toolsFor(trust, { payOnBehalf: true })) {
        const keys = Object.keys((spec.parameters.properties ?? {}) as object);
        for (const key of keys) {
          expect(key, `${spec.name}.${key}`).not.toMatch(
            /url|photo|picture|image|media|address|link|href/i,
          );
        }
      }
    }
  });

  it("sends no picture for a photo's address in a reply, and takes the address out", async () => {
    const words = "Here it is: https://content.example-cdn.test/photos/crv-1.jpg";
    const replyWith =
      (text: string): Turn =>
      (_request, outputs) =>
        outputs.length > 0 ? undefined : [call("reply_to_customer", { text, finished: true })];
    // Greeted first: a web address is never the first text of the thread.
    const h = harness(database, {
      script: byBuyerText({ hi: replyWith("Hello."), "show me the car": replyWith(words) }),
    });
    const phone = newPhone();
    await h.text(phone, "hi");
    await h.text(phone, "show me the car");
    const sent = h.messaging.sent.at(-1);
    // Only a stored car's page address may stay in a reply (rule 11), and a photo's is not one.
    expect(sent?.message.body).toBe(`Here it is: ${LINK_REMOVED}`);
    expect(sent?.message.media).toBeUndefined();
    expect(sent?.message.parts).toBeUndefined();
  });
});

describe("a text that carries cars", () => {
  it("sends each car's photo and then its card, in order, with the words last", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const photos = realPhotos(6, "crv");
    const { phone, scope, conversationId, rows } = await buyerWithCars(h, [
      { photo_urls: photos, price: 25480, miles: 31204, base_exterior_color: "Gray" },
      { photo_urls: [], make: "Toyota", model: "RAV4", trim: "XLE" },
      { photo_urls: realPhotos(8, "cx5") },
    ]);
    const [one, two, three] = rows;
    const { result } = await sendCars(h, scope, conversationId, {
      items: rows.map((row) => ({ listing: row.id })),
    });
    expect(result.status).toBe("sent");
    const parts = h.messaging.partsSent(phone).at(-1) ?? [];
    expect(parts.map((part) => part.type)).toEqual(["media", "text", "media", "text"]);
    expect(parts[0]).toEqual({ type: "media", url: photos[0] });
    const firstCard = parts[1]?.type === "text" ? parts[1].value : "";
    expect(firstCard.split("\n\n")[0]?.split("\n")[0]).toBe("2025 Mazda CX-5 2.5 S Select");
    expect(firstCard).toContain(`$25,480${DOT}31,204 miles`);
    // The car with no photo follows in the same text part, and says it has none.
    expect(firstCard).toContain("2025 Toyota RAV4 XLE");
    expect(firstCard).toContain(NO_PHOTOS_LINE);
    expect(parts[2]).toEqual({ type: "media", url: three?.photoUrl });
    expect(parts[3]?.type === "text" ? parts[3].value : "").toMatch(
      /\n\nWant a closer look at any of these\?$/,
    );
    expect(one && two && three).toBeTruthy();
  });

  it("sends the words before the cards when the text asks for it, and sends and keeps the same order", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const { phone, scope, conversationId, rows } = await buyerWithCars(h, [
      { photo_urls: realPhotos(6, "crv") },
      { photo_urls: [], make: "Toyota", model: "RAV4", trim: "XLE" },
    ]);
    const words = "Watching for: a test.\n\nHere are the newest matches.";
    const { result } = await sendCars(
      h,
      scope,
      conversationId,
      { items: rows.map((row) => ({ listing: row.id })), numbered: true, wordsFirst: true },
      words,
    );
    expect(result.status).toBe("sent");
    const parts = h.messaging.partsSent(phone).at(-1) ?? [];
    expect(parts.map((part) => part.type)).toEqual(["text", "media", "text"]);
    expect(parts[0]).toEqual({ type: "text", value: words });
    expect(parts[1]).toEqual({ type: "media", url: rows[0]?.photoUrl });
    const cards = parts[2]?.type === "text" ? parts[2].value : "";
    expect(cards).toMatch(/^1\. /);
    expect(cards).toMatch(/\n\n2\. 2025 Toyota RAV4 XLE/);
    expect(cards).not.toContain("Here are");
    // The body sent and the body kept are the words, then each card, in that order.
    const body = h.messaging.bodies(phone).at(-1) ?? "";
    expect(body.startsWith(`${words}\n\n1. `)).toBe(true);
    expect(body.endsWith(cards.split("\n\n").at(-1) ?? "missing")).toBe(true);
    const stored = await scope.run((tx) =>
      tx.select({ body: messages.body }).from(messages).where(eq(messages.direction, "out")),
    );
    expect(stored.map((row) => row.body)).toContain(body);
  });

  it("sends no picture for a stored .webp or .avif photo, and says it has none only under the threshold", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const { phone, scope, conversationId, rows } = await buyerWithCars(h, [
      { photo_urls: realPhotos(6, "crv") },
      { photo_urls: realPhotos(6, "rav4") },
      { photo_urls: realPhotos(6, "cx5") },
    ]);
    const [one, two, three] = rows;
    // Rows stored before the desk held photos to the provider's list.
    await systemRun(h.ambaron.db, async (tx) => {
      await tx
        .update(listings)
        .set({ photoUrl: "https://content.example-cdn.test/1/2/0x0/crv-1.webp" })
        .where(eq(listings.id, one?.id ?? ""));
      // A row whose dealer had a single photo, of a type that cannot be sent.
      await tx
        .update(listings)
        .set({ photoUrl: "https://content.example-cdn.test/1/2/0x0/cx5-1.AVIF", photoCount: 1 })
        .where(eq(listings.id, three?.id ?? ""));
    });
    expect(one?.photoCount).toBe(6);
    const { result } = await sendCars(h, scope, conversationId, {
      items: rows.map((row) => ({ listing: row.id })),
    });
    expect(result.status).toBe("sent");
    const parts = h.messaging.partsSent(phone).at(-1) ?? [];
    expect(parts.map((part) => part.type)).toEqual(["text", "media", "text"]);
    expect(parts[1]).toEqual({ type: "media", url: two?.photoUrl });
    const cards = parts.flatMap((part) => (part.type === "text" ? [part.value] : []));
    // The first car's dealer has six photos, none that can be sent: its card stands alone
    // before the second's photo, and does not say the dealer has none.
    expect(cards[0]).not.toContain(NO_PHOTOS_LINE);
    expect(cards[0]?.split("\n")[0]).toMatch(/^2025 Mazda CX-5/);
    expect(cards[1]?.split("\n\n")[0]).not.toContain(NO_PHOTOS_LINE);
    // The third's dealer has one photo: under the threshold, the line is there.
    expect(cards[1]?.split("\n\n")[1]?.split("\n").at(-1)).toBe(NO_PHOTOS_LINE);
    expect(JSON.stringify(parts)).not.toMatch(/webp|avif/i);
  });

  it("records a text whose pictures the provider refused as sent, with a note of the refusal", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const { phone, scope, conversationId, rows } = await buyerWithCars(h, [
      { photo_urls: realPhotos(6, "crv") },
      { photo_urls: realPhotos(6, "cx5") },
    ]);
    h.messaging.refusePictures = { status: 400, code: 1005, traceId: TRACE };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { action, result } = await sendCars(
        h,
        scope,
        conversationId,
        { items: rows.map((row) => ({ listing: row.id })) },
        "Want a closer look?",
        "pictures-refused",
      );
      expect(result.status).toBe("sent");
      // Offered once with its pictures, then once as its words alone under its own key.
      expect(h.messaging.refusedForPictures.map((entry) => entry.idempotencyKey)).toEqual([
        "pictures-refused",
      ]);
      const sent = h.messaging.sent.at(-1);
      expect(sent?.idempotencyKey).toBe(`pictures-refused${WITHOUT_PICTURES_KEY_SUFFIX}`);
      const parts = h.messaging.partsSent(phone).at(-1) ?? [];
      expect(parts.map((part) => part.type)).toEqual(["text"]);
      expect(parts[0]?.type === "text" ? parts[0].value : "").toMatch(
        /^2025 Mazda CX-5[\s\S]*\n\n2025 Mazda CX-5[\s\S]*\n\nWant a closer look\?$/,
      );
      const [stored] = await scope.run((tx) =>
        tx.select().from(actions).where(eq(actions.id, action.id)),
      );
      expect(stored?.status).toBe("sent");
      const note = picturesLeftOutNote({ status: 400, code: 1005, traceId: TRACE });
      expect(stored?.error).toBe(note);
      // The provider's id for the refused request rides with the numbers, in the record and the
      // log line, so that the refusal can be looked up with the provider.
      expect(stored?.error).toContain(`(HTTP 400, code 1005, trace ${TRACE})`);
      // The buyer read the cards, so the cars count as shown.
      for (const row of rows) {
        expect((await statusOf(scope, row.id))?.status).toBe("shown");
      }
      expect(warn.mock.calls.map((args) => String(args[0]))).toEqual([
        `outbox: text ${action.id} ${note}`,
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("writes the note of a refusal from its numbers and a plain trace id, and drops anything else", () => {
    expect(picturesLeftOutNote({ status: 400, code: 1005 })).toBe(
      `${PICTURES_LEFT_OUT} (HTTP 400, code 1005)`,
    );
    expect(picturesLeftOutNote({ status: 400, code: 1005, traceId: TRACE })).toBe(
      `${PICTURES_LEFT_OUT} (HTTP 400, code 1005, trace ${TRACE})`,
    );
    for (const traceId of ["", "has spaces", "x".repeat(65), "a<b>", "https://p.test/x"]) {
      expect(picturesLeftOutNote({ status: 400, code: 1005, traceId })).toBe(
        `${PICTURES_LEFT_OUT} (HTTP 400, code 1005)`,
      );
    }
  });

  it("records a text failed when its words alone are refused too, and its cars stay unshown", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const { scope, conversationId, rows } = await buyerWithCars(h, [
      { photo_urls: realPhotos(6, "crv") },
    ]);
    h.messaging.refusePictures = { status: 400, code: 5007 };
    h.messaging.mode = "refuse";
    const { action, result } = await sendCars(h, scope, conversationId, {
      items: [{ listing: rows[0]?.id ?? "" }],
    });
    expect(result.status).toBe("failed");
    expect(h.messaging.refusedForPictures).toHaveLength(1);
    expect(h.messaging.attempts).toBe(3); // the greeting, the text, and its words alone
    const [stored] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.id, action.id)),
    );
    expect(stored?.status).toBe("failed");
    expect(stored?.error).not.toContain("without its pictures");
    expect((await statusOf(scope, rows[0]?.id ?? ""))?.status).toBe("considered");
  });

  it("sends a text with no pictures once, and records no note, when pictures would be refused", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const { scope, conversationId, rows } = await buyerWithCars(h, [{ photo_urls: [] }]);
    h.messaging.refusePictures = { status: 400, code: 1005 };
    const { action, result } = await sendCars(h, scope, conversationId, {
      items: [{ listing: rows[0]?.id ?? "" }],
    });
    expect(result.status).toBe("sent");
    expect(h.messaging.refusedForPictures).toEqual([]);
    const [stored] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.id, action.id)),
    );
    expect(stored?.error).toBeNull();
  });

  it("writes every figure from the stored row, whatever the text's own words say", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const { phone, scope, conversationId, rows } = await buyerWithCars(h, [{ price: 25250 }]);
    // A check changes the stored price before the text goes out. The card says the new one.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ price: 23999, priceWithFees: 23999 })
        .where(eq(listings.id, rows[0]?.id ?? "")),
    );
    await sendCars(
      h,
      scope,
      conversationId,
      { items: [{ listing: rows[0]?.id ?? "" }] },
      "This one is only $1.",
    );
    const sent = h.messaging.partsSent(phone).at(-1) ?? [];
    const words = sent.flatMap((part) => (part.type === "text" ? [part.value] : [])).join("\n");
    expect(words).toContain("$23,999");
    expect(words).not.toContain("$25,250");
    expect((await statusOf(scope, rows[0]?.id ?? ""))?.shownPrice).toBe(23999);
  });

  it("marks the cars shown, with the price on their cards, once the text is recorded as sent", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const { phone, scope, conversationId, rows } = await buyerWithCars(h, [
      { price: 25000 },
      { price: 21000 },
    ]);
    await sendCars(h, scope, conversationId, {
      items: rows.map((row) => ({ listing: row.id })),
      numbered: true,
    });
    const [one, two] = await Promise.all(rows.map((row) => statusOf(scope, row.id)));
    expect(one).toMatchObject({ status: "shown", shownPrice: 25000, shownSeq: 1 });
    expect(two).toMatchObject({ status: "shown", shownPrice: 21000, shownSeq: 2 });
    expect(one?.shownAt).toEqual(h.clock.now());
    const text = h.messaging.partsSent(phone).at(-1) ?? [];
    const words = text.flatMap((part) => (part.type === "text" ? [part.value] : [])).join("\n");
    expect(words).toMatch(/^1\. 2025 Mazda/m);
    expect(words).toMatch(/^2\. 2025 Mazda/m);
    // The thread keeps what the buyer read: the cards, then the words.
    const [stored] = await scope.run((tx) =>
      tx
        .select({ body: messages.body })
        .from(messages)
        .where(eq(messages.conversationId, conversationId))
        .orderBy(messages.seq)
        .then((all) => all.slice(-1)),
    );
    expect(stored?.body).toMatch(/^1\. 2025 Mazda CX-5/);
    expect(stored?.body).toMatch(/Want a closer look at any of these\?$/);
  });

  it("carries the numbers on in the next list", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const { phone, scope, conversationId, rows } = await buyerWithCars(h, [{}, {}, {}]);
    const [a, b, c] = rows;
    await sendCars(h, scope, conversationId, {
      items: [{ listing: a?.id ?? "" }, { listing: b?.id ?? "" }],
      numbered: true,
    });
    h.clock.advanceMinutes(60);
    await sendCars(h, scope, conversationId, { items: [{ listing: c?.id ?? "" }], numbered: true });
    const last = h.messaging.partsSent(phone).at(-1) ?? [];
    expect(last.flatMap((part) => (part.type === "text" ? [part.value] : []))[0]).toMatch(
      /^3\. 2025/,
    );
    expect((await statusOf(scope, c?.id ?? ""))?.shownSeq).toBe(3);
  });

  it("puts page addresses on the cards only when asked", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const { phone, scope, conversationId, rows } = await buyerWithCars(h, [{}]);
    const items = [{ listing: rows[0]?.id ?? "" }];
    await sendCars(h, scope, conversationId, { items });
    const plain = h.messaging.partsSent(phone).at(-1) ?? [];
    expect(JSON.stringify(plain.filter((part) => part.type === "text"))).not.toContain(
      "example-dealer",
    );
    await sendCars(h, scope, conversationId, { items, addresses: true });
    const withPages = h.messaging.partsSent(phone).at(-1) ?? [];
    expect(JSON.stringify(withPages.filter((part) => part.type === "text"))).toContain(
      rows[0]?.pageUrl ?? "missing",
    );
  });

  it("sends a car that is no longer listed as its one-line card, with no photo, and does not mark it shown", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const { phone, scope, conversationId, rows } = await buyerWithCars(h, [{}]);
    await sendCars(h, scope, conversationId, {
      items: [{ listing: rows[0]?.id ?? "", gone: true }],
    });
    expect(h.messaging.partsSent(phone).at(-1)).toEqual([
      {
        type: "text",
        value:
          "2025 Mazda CX-5 2.5 S Select at Example Mazda is no longer listed.\n\nWant a closer look at any of these?",
      },
    ]);
    expect((await statusOf(scope, rows[0]?.id ?? ""))?.status).toBe("considered");
  });

  it.each([
    ["is refused", "refuse", "failed"],
    ["cannot be confirmed", "unknown", "unknown"],
  ] as const)("leaves the cars as they were when the text %s", async (_what, mode, status) => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const { scope, conversationId, rows } = await buyerWithCars(h, [{}]);
    h.messaging.mode = mode;
    const { result } = await sendCars(h, scope, conversationId, {
      items: [{ listing: rows[0]?.id ?? "" }],
    });
    expect(result.status).toBe(status);
    const row = await statusOf(scope, rows[0]?.id ?? "");
    expect(row).toMatchObject({ status: "considered", shownAt: null, shownPrice: null });
  });

  it("is never the first text of the buyer's thread", async () => {
    const h = harness(database);
    const { phone, scope, conversationId, rows } = await buyerWithCars(h, [{}], { greeted: false });
    const { result } = await sendCars(h, scope, conversationId, {
      items: [{ listing: rows[0]?.id ?? "" }],
    });
    expect(result.status).toBe("failed");
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect((await statusOf(scope, rows[0]?.id ?? ""))?.status).toBe("considered");
  });

  it("is not sent with another buyer's car, or one that has run out or is gone", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const first = await buyerWithCars(h, [{}]);
    const second = await buyerWithCars(h, [{}, {}]);
    const attempts = h.messaging.attempts;
    // The other buyer's car.
    const theirs = await sendCars(h, second.scope, second.conversationId, {
      items: [{ listing: second.rows[0]?.id ?? "" }, { listing: first.rows[0]?.id ?? "" }],
    });
    expect(theirs.result.status).toBe("failed");
    // A car marked gone by a check.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ status: "gone" })
        .where(eq(listings.id, second.rows[1]?.id ?? "")),
    );
    const gone = await sendCars(h, second.scope, second.conversationId, {
      items: [{ listing: second.rows[1]?.id ?? "" }],
    });
    expect(gone.result.status).toBe("failed");
    // A car past its end.
    h.clock.advanceMinutes(8 * 24 * 60);
    const old = await sendCars(h, second.scope, second.conversationId, {
      items: [{ listing: second.rows[0]?.id ?? "" }],
    });
    expect(old.result.status).toBe("failed");
    expect(h.messaging.attempts).toBe(attempts);
    const [failed] = await second.scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.id, theirs.action.id)),
    );
    expect(failed?.error).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
    expect((await statusOf(first.scope, first.rows[0]?.id ?? ""))?.status).toBe("considered");
  });
});

describe("a reply the model writes", () => {
  it("is refused when it holds a web address and would be the first text of the thread, and goes once the thread has one of ours", async () => {
    // A stored car's page address is the one address a reply may keep (rule 11), so it is the
    // address that reaches the check on the first text: any other is taken out before it.
    const pageUrl = "https://www.example-dealer.test/inventory/first-text-car";
    const withAddress = `See ${pageUrl} for more.`;
    const inWords = "Hello. Tell me the car you want.";
    const reply = (text: string) => [call("reply_to_customer", { text, finished: true })];
    const h = harness(database, {
      script: byBuyerText({
        "show me": (_request, outputs) =>
          outputs.length === 0 ? reply(withAddress) : outputs.length === 1 ? reply(inWords) : [],
        "show me more": (_request, outputs) => (outputs.length === 0 ? reply(withAddress) : []),
      }),
    });
    // The buyer's first text is answered by nothing, so the thread holds no text of ours.
    const { phone } = await buyerWithCars(h, [{ vdp_url: pageUrl }], { greeted: false });
    await h.text(phone, "show me");
    const first = h.model.requests.at(-1) as ModelRequest;
    expect(toolOutputs(first)[0]).toEqual({ ok: false, error: FIRST_TEXT_ADDRESS_ERROR });
    expect(h.messaging.bodies(phone)).toEqual([inWords]);

    await h.text(phone, "show me more");
    expect(h.messaging.bodies(phone)).toEqual([inWords, withAddress]);
  });

  it("reads an address written with another full stop, and lets plain words through", () => {
    expect(readsAsWebAddress("ambaron。test/cars")).toBe(true);
    expect(readsAsWebAddress("www.example.test")).toBe(true);
    expect(readsAsWebAddress("Hello. Tell me the car you want.")).toBe(false);
  });
});
