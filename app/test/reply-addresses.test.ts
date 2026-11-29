// The web addresses a model's reply may carry (docs/listings.md, rule 11): only the stored page
// address of one of the buyer's own cars. Every other word that reads as an address is taken
// out and replaced by a fixed marker, and nothing else in the reply changes.

import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelRequest } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import {
  holdToStoredAddresses,
  LINK_REMOVED,
  linksRemovedNote,
  storedPageAddresses,
} from "../src/agent/reply-addresses.js";
import { FIRST_TEXT_ADDRESS_ERROR } from "../src/agent/tools.js";
import { readsAsWebAddress } from "../src/alerts/wording.js";
import type { Database } from "../src/db/client.js";
import { messages, runs, searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { cleanListing } from "../src/listings/desk.js";
import { storeListings } from "../src/listings/store.js";
import {
  byBuyerText,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  type Turn,
  toolOutputs,
} from "./helpers.js";
import { visorRow } from "./listing-fixtures.js";

// The read of stored addresses, watched, so a test can say that an ordinary reply makes none.
vi.mock("../src/agent/reply-addresses.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/agent/reply-addresses.js")>();
  return { ...real, storedPageAddresses: vi.fn(real.storedPageAddresses) };
});

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(() => {
  vi.mocked(storedPageAddresses).mockClear();
});

const STORED = "https://www.example-dealer.test/inventory/used-2025-mazda-cx-5-a1";
const OTHER_STORED = "https://cars.example-motors.test/vdp/2024-toyota-rav4?id=88";
const stored = new Set([STORED, OTHER_STORED]);
const hold = (text: string) => holdToStoredAddresses(text, stored);

describe("holding a reply to the stored addresses", () => {
  it("keeps a stored address alone, in brackets, before a full stop and twice", () => {
    for (const text of [
      STORED,
      `(${STORED})`,
      `Here it is: ${STORED}.`,
      `"${STORED}",`,
      `<${STORED}>`,
      `\u201c${STORED}\u201d`,
      `First ${STORED} and again ${STORED}!`,
      `Both: ${STORED}, ${OTHER_STORED}?`,
    ]) {
      expect(hold(text), text).toEqual({ text, removed: 0 });
    }
  });

  it("takes out an address on another host and keeps the punctuation around it", () => {
    expect(hold("See it at https://evil.example/x.")).toEqual({
      text: `See it at ${LINK_REMOVED}.`,
      removed: 1,
    });
    expect(hold("(https://evil.example/x).")).toEqual({ text: `(${LINK_REMOVED}).`, removed: 1 });
  });

  it("takes out a stored address with anything changed or added", () => {
    for (const word of [
      `${STORED}/more`,
      `${STORED}x`,
      `${STORED}?utm=1`,
      `${STORED}#photos`,
      `${STORED}/`,
      STORED.toUpperCase(),
      STORED.replace("www.example-dealer", "www.Example-dealer"),
      STORED.replace("https:", "http:"),
      STORED.replace("https://", ""),
      STORED.replace("https://www.", ""),
      STORED.replace("example-dealer.test", "example-dealer\uff0etest"),
      STORED.replace("example-dealer.test", "example-dealer\u3002test"),
      `${OTHER_STORED}&more=2`,
      // Edge punctuation outside the fixed sets is not punctuation here.
      `*${STORED}*`,
      `${STORED}-`,
      `${STORED}'s`,
    ]) {
      expect(hold(`Look: ${word} now`), word).toEqual({
        text: `Look: ${LINK_REMOVED} now`,
        removed: 1,
      });
    }
  });

  it("takes out www. forms and bare dotted names", () => {
    expect(hold("Try www.evil.example or kbb.com, or KBB.COM.")).toEqual({
      text: `Try ${LINK_REMOVED} or ${LINK_REMOVED}, or ${LINK_REMOVED}.`,
      removed: 3,
    });
    expect(hold("kbb\uff0ecom and kbb\u3002com")).toEqual({
      text: `${LINK_REMOVED} and ${LINK_REMOVED}`,
      removed: 2,
    });
  });

  it("keeps one plain email address and takes out anything looser that holds an @", () => {
    for (const text of [
      "Your email is pat.lee+cars@example.com.",
      "(pat@mail.example.co.uk)",
      "Is it <pat_lee@example.org>?",
    ]) {
      expect(hold(text), text).toEqual({ text, removed: 0 });
    }
    for (const word of [
      "pat@example.com/reset",
      "pat@example.com?x=1",
      "mailto:pat@example.com",
      "https://pat@example.com",
      "pat@evil.example.x",
      "pat@@example.com",
      "pat@-evil.example",
      "p\u00e1t@example.com",
      "pat@ex\u00e1mple.com",
      "pat@example.com@evil.example",
    ]) {
      expect(hold(`Write to ${word} today`), word).toEqual({
        text: `Write to ${LINK_REMOVED} today`,
        removed: 1,
      });
    }
  });

  it("takes out an address with userinfo that names a stored host", () => {
    expect(hold("https://www.example-dealer.test@evil.example/")).toEqual({
      text: LINK_REMOVED,
      removed: 1,
    });
    expect(hold(`${STORED}@evil.example`)).toEqual({ text: LINK_REMOVED, removed: 1 });
  });

  it("takes out a word with a stored address and another address glued to it, whole", () => {
    for (const word of [
      `${STORED},https://evil.example/x`,
      `${STORED}${STORED}`,
      `${STORED}/https://evil.example`,
      `https://evil.example/${STORED}`,
      `${STORED}.evil.example`,
    ]) {
      expect(hold(`${word}.`), word).toEqual({ text: `${LINK_REMOVED}.`, removed: 1 });
    }
  });

  it("replaces a reply that is one address with the marker, never with nothing", () => {
    expect(hold("https://evil.example/x")).toEqual({ text: LINK_REMOVED, removed: 1 });
    expect(hold("evil.example")).toEqual({ text: LINK_REMOVED, removed: 1 });
  });

  it("returns a reply with no address exactly as it was", () => {
    for (const text of [
      "Hello. Tell me the car you want.",
      "It's a 2.5L engine, e.g. the S trim (U.S. spec).",
      "  two  spaces\n\nand a line\tbreak  ",
      "",
    ]) {
      expect(hold(text), text).toEqual({ text, removed: 0 });
    }
  });

  it("keeps line breaks and repeated spaces byte for byte around what it takes out", () => {
    const text = `Hi,\n\n  look at  https://evil.example/a\u00a0and\t\t${STORED}\r\n\u3000kbb.com. \n`;
    expect(hold(text)).toEqual({
      text: `Hi,\n\n  look at  ${LINK_REMOVED}\u00a0and\t\t${STORED}\r\n\u3000${LINK_REMOVED}. \n`,
      removed: 2,
    });
  });

  it("takes out ordinary words the reader takes for addresses: the known cost", () => {
    expect(hold("Built on Node.js. It is fine.So is this.")).toEqual({
      text: `Built on ${LINK_REMOVED}. It is ${LINK_REMOVED} is this.`,
      removed: 2,
    });
  });

  it("writes a marker that does not read as a web address, with any edge punctuation", () => {
    expect(readsAsWebAddress(LINK_REMOVED)).toBe(false);
    for (const mark of "([<\"'\u201c\u2018.,;:!?)]>\u201d\u2019") {
      expect(readsAsWebAddress(`${mark}${LINK_REMOVED}${mark}${mark}`), mark).toBe(false);
    }
  });

  it("holds generated replies: only addresses change, and what is left holds no other address", () => {
    let seed = 7;
    const next = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    const plain = ["Hello", "the", "CR-V", "e.g.", "2.5L", "$25,000", "ok", "U.S.", "it's", ""];
    const allowed = [STORED, OTHER_STORED, "pat@example.com"];
    const foreign = [
      "https://evil.example",
      "www.evil.example",
      "kbb.com",
      `${STORED}/x`,
      "pat@example.com/x",
      "evil\uff0eexample",
      "://",
    ];
    const lead = ["", "(", '"', "[", "\u201c"];
    const trail = ["", ".", ",", ").", "!", "?", '"', "\u2019"];
    const spaces = [" ", "  ", "\n", "\n\n", "\t", "\u00a0", "\u3000", "\r\n"];
    for (let round = 0; round < 400; round += 1) {
      const words: { word: string; kind: "plain" | "allowed" | "foreign" }[] = [];
      for (let i = 0, count = 1 + next(12); i < count; i += 1) {
        const kind = (["plain", "plain", "allowed", "foreign"] as const)[next(4)] ?? "plain";
        const pool = kind === "plain" ? plain : kind === "allowed" ? allowed : foreign;
        const core = pool[next(pool.length)] ?? "";
        const edged =
          kind === "plain" ? core : `${lead[next(lead.length)]}${core}${trail[next(trail.length)]}`;
        words.push({ word: edged, kind });
      }
      const gaps = words.map(() => spaces[next(spaces.length)] ?? " ");
      const text = words.map((w, i) => `${w.word}${i < words.length - 1 ? gaps[i] : ""}`).join("");
      const held = hold(text);
      const expected = words
        .map((w, i) => {
          const out =
            w.kind === "foreign"
              ? w.word.replace(/^([(["\u201c]*)(.*?)([.,)!?"\u2019]*)$/su, `$1${LINK_REMOVED}$3`)
              : w.word;
          return `${out}${i < words.length - 1 ? gaps[i] : ""}`;
        })
        .join("");
      expect(held.text, JSON.stringify(text)).toBe(expected);
      expect(held.removed).toBe(words.filter((w) => w.kind === "foreign").length);
      // Holding again changes nothing: no address is left that the rule takes out.
      expect(hold(held.text)).toEqual({ text: held.text, removed: 0 });
      // What still reads as an address is only what was allowed.
      expect(readsAsWebAddress(held.text)).toBe(words.some((w) => w.kind === "allowed"));
    }
  });

  it("cannot make the longest reply too long for the texting provider", () => {
    // The shortest word that reads as an address is three characters, and the marker is 14.
    const longest = Array.from({ length: 300 }, () => "://").join(" ");
    expect(longest.length).toBeLessThanOrEqual(1200);
    const held = hold(longest);
    expect(held.removed).toBe(300);
    // Linq's limit on a text's words (MAX_BODY_LENGTH in src/channels/linq.ts).
    expect(held.text.length).toBe(300 * LINK_REMOVED.length + 299);
    expect(held.text.length).toBeLessThan(10_000);
  });
});

describe("what the model is told", () => {
  it("says the count and the fixed note, for one address and for several", () => {
    expect(linksRemovedNote(1, true)).toBe(
      "Code took 1 web address out of that reply and put [link removed] in its place: a reply may hold only the page address of one of the buyer's own cars, exactly as car_details gives it. The buyer has the rest of the reply. Do not send the address again.",
    );
    expect(linksRemovedNote(3, false)).toBe(
      "Code took 3 web addresses out of that reply and put [link removed] in their place: a reply may hold only the page address of one of the buyer's own cars, exactly as car_details gives it. Do not send those addresses again.",
    );
  });
});

/** A buyer greeted once, with a search and one stored car per page address. */
async function buyerWithCars(h: Harness, pageUrls: string[]) {
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  // Written as the owner role: a run stores a search as pending until its read-back is sent.
  const [search] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(searches)
      .values({ customerId: scope.customerId, postalCode: "33101", status: "active" })
      .returning({ id: searches.id }),
  );
  const now = h.clock.now();
  const cars = pageUrls.map((url) => {
    const car = cleanListing(visorRow({ vdp_url: url }), {
      provider: "visor",
      now,
      photosMinForReal: 4,
    });
    if (!car || car.pageUrl !== url) {
      throw new Error("the fixture did not clean to the page address it was given");
    }
    return car;
  });
  await scope.run((tx) => storeListings(tx, scope.customerId, search?.id ?? "", cars, now));
  return { phone, scope };
}

/** What the thread holds of Ambaron's own texts, as stored, oldest first. */
async function storedOut(scope: Scope): Promise<string[]> {
  const rows = await scope.run((tx) =>
    tx
      .select({ body: messages.body })
      .from(messages)
      .where(and(eq(messages.customerId, scope.customerId), eq(messages.direction, "out")))
      .orderBy(asc(messages.seq)),
  );
  return rows.map((row) => row.body);
}

/** A turn that sends one reply, with the arguments as the real model sends them, then stops. */
const replyWith =
  (text: string, finished = true): Turn =>
  (_request, outputs) =>
    outputs.length > 0
      ? undefined
      : [
          {
            id: "call_reply",
            name: "reply_to_customer",
            arguments: JSON.stringify({ text, finished }),
          },
        ];

describe("a reply through the real path", () => {
  it("sends the buyer's own car's address and takes out a foreign one, and stores what it sent", async () => {
    const said = `This one: ${STORED}. Or compare at https://evil.example/deal.`;
    const h = harness(database, {
      // Not finished, so the model is asked again and is shown what the reply tool answered.
      script: byBuyerText({ hi: replyWith("Hello."), "send the link": replyWith(said, false) }),
    });
    const { phone, scope } = await buyerWithCars(h, [STORED]);
    await h.text(phone, "send the link");
    const sent = `This one: ${STORED}. Or compare at ${LINK_REMOVED}.`;
    expect(h.messaging.bodies(phone)).toEqual(["Hello.", sent]);
    expect(await storedOut(scope)).toEqual(["Hello.", sent]);
    const last = h.model.requests.at(-1) as ModelRequest;
    expect(toolOutputs(last).at(-1)).toEqual({
      ok: true,
      status: "sent",
      links_removed: 1,
      note: linksRemovedNote(1, true),
    });
    expect(storedPageAddresses).toHaveBeenCalledTimes(1);
  });

  it("makes no read of stored addresses for a reply with none", async () => {
    const h = harness(database, {
      script: byBuyerText({ hi: replyWith("Hello."), "any news": replyWith("Not yet.", false) }),
    });
    const { phone } = await buyerWithCars(h, [STORED]);
    await h.text(phone, "any news");
    expect(h.messaging.bodies(phone)).toEqual(["Hello.", "Not yet."]);
    expect(toolOutputs(h.model.requests.at(-1) as ModelRequest).at(-1)).toEqual({
      ok: true,
      status: "sent",
    });
    expect(storedPageAddresses).not.toHaveBeenCalled();
  });

  it("takes out another buyer's car's address, and a car's that has run out", async () => {
    const theirs = "https://www.example-dealer.test/inventory/someone-elses-car";
    const old = "https://www.example-dealer.test/inventory/car-past-its-end";
    const h = harness(database, {
      script: byBuyerText({
        hi: replyWith("Hello."),
        "send them": replyWith(`${theirs} ${old} ${STORED}`, false),
      }),
    });
    await buyerWithCars(h, [theirs]);
    const { phone, scope } = await buyerWithCars(h, [old]);
    // A considered car runs out 7 days after it was last seen (docs/listings.md, rule 4).
    h.clock.advanceMinutes(8 * 24 * 60);
    await scope.run(async (tx) => {
      const [search] = await tx.select({ id: searches.id }).from(searches).limit(1);
      const car = cleanListing(visorRow({ vdp_url: STORED }), {
        provider: "visor",
        now: h.clock.now(),
        photosMinForReal: 4,
      });
      if (!car) {
        throw new Error("the fixture did not clean");
      }
      await storeListings(tx, scope.customerId, search?.id ?? "", [car], h.clock.now());
    });
    await h.text(phone, "send them");
    expect(h.messaging.bodies(phone).at(-1)).toBe(`${LINK_REMOVED} ${LINK_REMOVED} ${STORED}`);
    expect(toolOutputs(h.model.requests.at(-1) as ModelRequest).at(-1)).toMatchObject({
      links_removed: 2,
      note: linksRemovedNote(2, true),
    });
  });

  it("takes out a link a report from outside passes on", async () => {
    const passedOn = "Bayside Motors says to book at https://bayside.example/book now.";
    const h = harness(database, {
      script: byBuyerText({ hi: replyWith("Hello.") }, replyWith(passedOn)),
    });
    const { phone, scope } = await buyerWithCars(h, [STORED]);
    await h.ambaron.router.ingest({
      type: "outside.report",
      source: "Bayside Motors",
      externalId: "report-link",
      customerId: scope.customerId,
      summary: "Book a test drive at https://bayside.example/book",
    });
    // The reply came from the report's own run, at the trust of outside content.
    const trusts = await scope.run((tx) => tx.select({ trust: runs.trust }).from(runs));
    expect(trusts.map((row) => row.trust).sort()).toEqual(["customer", "third_party"]);
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      `Bayside Motors says to book at ${LINK_REMOVED} now.`,
    );
    expect(await storedOut(scope)).toContain(`Bayside Motors says to book at ${LINK_REMOVED} now.`);
  });

  it("holds the model's plain-text answer the same way", async () => {
    const h = harness(database, {
      script: (request) => {
        const outputs = toolOutputs(request);
        if (outputs.length > 0) {
          return { toolCalls: [] };
        }
        return request.messages.some(
          (message) => message.role === "user" && String(message.content).includes("plain please"),
        )
          ? { text: `Here: ${STORED} and www.evil.example.`, toolCalls: [] }
          : { toolCalls: [call("reply_to_customer", { text: "Hello.", finished: true })] };
      },
    });
    const { phone, scope } = await buyerWithCars(h, [STORED]);
    await h.text(phone, "plain please");
    const sent = `Here: ${STORED} and ${LINK_REMOVED}.`;
    expect(h.messaging.bodies(phone).at(-1)).toBe(sent);
    expect((await storedOut(scope)).at(-1)).toBe(sent);
  });

  it("lets a first text go once its only addresses were taken out, and refuses one that keeps a stored address", async () => {
    const h = harness(database, {
      script: byBuyerText({
        hi: replyWith("Hi, see https://evil.example/start for what I do."),
      }),
    });
    const phone = newPhone();
    await h.text(phone, "hi");
    expect(h.messaging.bodies(phone)).toEqual([`Hi, see ${LINK_REMOVED} for what I do.`]);

    // A buyer whose thread holds no text of ours, with a stored car: its address in the
    // first text is refused as any address is there today.
    const quiet = harness(database, {
      script: byBuyerText({ "send it": replyWith(`Here: ${STORED} and evil.example`) }),
    });
    const silent = newPhone();
    await quiet.text(silent, "hello there");
    const scope = await quiet.scopeFor(silent);
    const [search] = await systemRun(quiet.ambaron.db, (tx) =>
      tx
        .insert(searches)
        .values({ customerId: scope.customerId, postalCode: "33101", status: "active" })
        .returning({ id: searches.id }),
    );
    const car = cleanListing(visorRow({ vdp_url: STORED }), {
      provider: "visor",
      now: quiet.clock.now(),
      photosMinForReal: 4,
    });
    if (!car) {
      throw new Error("the fixture did not clean");
    }
    await scope.run((tx) =>
      storeListings(tx, scope.customerId, search?.id ?? "", [car], quiet.clock.now()),
    );
    await quiet.text(silent, "send it");
    expect(quiet.messaging.bodies(silent)).toEqual([]);
    expect(toolOutputs(quiet.model.requests.at(-1) as ModelRequest).at(-1)).toEqual({
      ok: false,
      error: FIRST_TEXT_ADDRESS_ERROR,
    });
  });

  it("tells the model of addresses taken out of a reply that did not go out", async () => {
    const h = harness(database, {
      script: byBuyerText({
        hi: replyWith("Hello."),
        "send links": replyWith("Look at kbb.com and edmunds.com"),
      }),
    });
    const { phone } = await buyerWithCars(h, [STORED]);
    h.messaging.mode = "refuse";
    await h.text(phone, "send links");
    h.messaging.mode = "ok";
    expect(toolOutputs(h.model.requests.at(-1) as ModelRequest).at(-1)).toEqual({
      ok: false,
      status: "failed",
      links_removed: 2,
      note: `It did not go out. ${linksRemovedNote(2, false)}`,
    });
  });
});
