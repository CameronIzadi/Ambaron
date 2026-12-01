// `npm run dealers -- <verb>` (docs/dealers.md, "The command"), run on the stand-in listings
// provider's made-up dealers and an in-process database, as Cameron or an AI session would run it.
// Nothing reaches the network.

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CONFIRM_NEEDS_A_PERSON,
  commandSettings,
  confirmTyped,
  environmentLine,
  FILE_MAX_BYTES,
  runDealers,
  USAGE,
} from "../scripts/dealers-lib.js";
import { recordPassAsk } from "../src/billing/pass-asks.js";
import { joinPassWaitlist } from "../src/billing/pass-waitlist.js";
import { SettingsError } from "../src/config.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
import { dealerInvites, dealerOptins, dealers } from "../src/db/schema/pass.js";
import { customers, searches } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import {
  addDealerNo,
  DEALER_INVITE_PATH,
  REPLY_HELD,
  readDealerInvite,
  sendDealerConfirmations,
} from "../src/dealers/directory.js";
import { FakeDealerEmail } from "../src/dealers/fake.js";
import { ListingCalls } from "../src/listings/calls.js";
import { ListingDesk } from "../src/listings/desk.js";
import { FakeListings } from "../src/listings/fake.js";
import { freshDatabase } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const SUNFIELD = "00000000-0000-4000-8000-000000000004";
const BAYSIDE = "00000000-0000-4000-8000-000000000001";
const CORAL = "00000000-0000-4000-8000-000000000002";
const PALM = "00000000-0000-4000-8000-000000000005";
const KEYSTONE = "00000000-0000-4000-8000-000000000006";
const ENVIRONMENT =
  "Running against test: an in-process database on this machine, with listings from the stand-in's made-up stores.";

function command(
  files: Record<string, string> = {},
  options: {
    terminal?: { interactive: boolean; typed?: string };
    beforeWrite?: Parameters<typeof runDealers>[1]["beforeWrite"];
  } = {},
) {
  const provider = new FakeListings({ clock: new ManualClock() });
  const desk = new ListingDesk({
    provider,
    ledger: new ListingCalls(database.db),
    clock: new ManualClock(),
    dailyBudgetCents: 200,
    photosMinForReal: 4,
    log: () => {},
  });
  const lines: string[] = [];
  const errors: string[] = [];
  const asked: string[] = [];
  const run = (...argv: string[]) =>
    runDealers(argv, {
      db: database.db,
      desk,
      provider: provider.name,
      baseUrl: "https://ambaron.test",
      inviteDays: 45,
      environment: ENVIRONMENT,
      out: (line) => lines.push(line),
      err: (line) => errors.push(line),
      readFile: async (path) => {
        const text = files[path];
        if (text === undefined) {
          throw new Error("no such file");
        }
        return new TextEncoder().encode(text);
      },
      ...(options.terminal
        ? {
            terminal: {
              interactive: options.terminal.interactive,
              ask: async (question: string) => {
                asked.push(question);
                return options.terminal?.typed ?? "";
              },
            },
          }
        : {}),
      ...(options.beforeWrite ? { beforeWrite: options.beforeWrite } : {}),
    });
  return { run, lines, errors, asked, provider };
}

function linkIn(lines: readonly string[]): string {
  const link = lines.find((line) => line.includes(DEALER_INVITE_PATH));
  if (!link) {
    throw new Error("no link was printed");
  }
  return link.slice(link.indexOf("https://")).split(" ")[0] ?? "";
}

async function liveInvites(ref: string) {
  return systemRun(database.db, (tx) =>
    tx
      .select({ usedAt: dealerInvites.usedAt, withdrawnAt: dealerInvites.withdrawnAt })
      .from(dealerInvites)
      .innerJoin(dealers, eq(dealers.id, dealerInvites.dealerId))
      .where(eq(dealers.providerRef, ref)),
  ).then((rows) => rows.filter((row) => row.usedAt === null && row.withdrawnAt === null));
}

async function confirmedOptIns(): Promise<number> {
  const result = await systemRun(database.db, (tx) =>
    tx.execute(sql`select count(*)::int as n from dealer_optins where status = 'confirmed'`),
  );
  const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as {
    n: number;
  }[];
  return rows[0]?.n ?? 0;
}

describe("its own settings", () => {
  const prod = {
    AMBARON_ENV: "production",
    DATABASE_URL: "postgres://owner:secret@db.example/ambaron",
    PUBLIC_BASE_URL: "https://ambaron.test",
    LISTINGS: "visor",
    VISOR_API_KEY: "vk_test_guards_nothing",
  };

  it("needs in production only the database, an https base, and Visor with its key", () => {
    const settings = commandSettings(prod as NodeJS.ProcessEnv);
    expect(settings).toMatchObject({ AMBARON_ENV: "production", listings: "visor" });
    // The first line names, and never shows a value.
    const line = environmentLine(settings);
    expect(line).toBe(
      "Running against production: the database DATABASE_URL names, with listings from Visor.",
    );
    expect(line).not.toContain("secret");
    expect(line).not.toContain("vk_test");
  });

  it("refuses in production a missing database, an http base, a stand-in, and no key, in words that name settings only", () => {
    for (const [over, words] of [
      [{ DATABASE_URL: undefined }, "production needs DATABASE_URL"],
      [
        { PUBLIC_BASE_URL: "http://ambaron.test" },
        "production needs PUBLIC_BASE_URL to be an https address",
      ],
      [{ LISTINGS: "stand-in" }, "production needs LISTINGS to be visor"],
      [{ LISTINGS: undefined }, "the dealers command needs LISTINGS=visor and VISOR_API_KEY"],
      [{ VISOR_API_KEY: undefined }, "LISTINGS=visor needs VISOR_API_KEY"],
    ] as const) {
      expect(() => commandSettings({ ...prod, ...over } as NodeJS.ProcessEnv), words).toThrow(
        new SettingsError(words),
      );
    }
  });
});

describe("find", () => {
  it("lists the stores of a name in a town with the provider's id, their street address and website, after the line naming where it runs", async () => {
    const c = command();
    expect(await c.run("find", "Sunfield", "Honda", "--town", "Doral")).toBe(0);
    expect(c.lines[0]).toBe(ENVIRONMENT);
    expect(c.lines[1]).toBe(
      `${SUNFIELD}  Sunfield Honda  |  130 Example Way, Doral, FL, 33101  |  https://www.sunfield-honda.example/`,
    );
  });

  it("answers one JSON object on stdout with --json, and its diagnostics on stderr", async () => {
    const c = command();
    expect(await c.run("find", "--website", "bayside-motors.example", "--json")).toBe(0);
    expect(c.lines).toHaveLength(1);
    expect(JSON.parse(c.lines[0] ?? "")).toEqual({
      dealers: [
        {
          providerRef: BAYSIDE,
          name: "Bayside Motors",
          street: "100 Example Way",
          city: "Miami",
          state: "FL",
          postalCode: "33101",
          website: "https://www.bayside-motors.example/",
        },
      ],
    });
    expect(c.errors).toEqual([ENVIRONMENT]);
    const none = command();
    expect(await none.run("find", "Nowhere", "Motors")).toBe(1);
    expect(none.lines.at(-1)).toBe(
      "No store matched. Try fewer words of the name, or the website.",
    );
  });

  it("cleans every value it prints of line breaks and control characters", async () => {
    const c = command();
    c.provider.dealers.push({
      ...structuredClone(c.provider.dealers[0] as (typeof c.provider.dealers)[number]),
      dealer_id: "00000000-0000-4000-8000-000000000066",
      name: `Evil\nMotors${String.fromCharCode(27)}[31m`,
    });
    await c.run("find", "Evil");
    for (const line of c.lines) {
      expect(/\p{Cc}/u.test(line), line).toBe(false);
    }
  });
});

describe("invite", () => {
  it("puts the store on the list and prints which of three things happened, plain and in JSON", async () => {
    const c = command();
    expect(await c.run("invite", "--dealer", SUNFIELD, "--to", "pat@sunfield-honda.example")).toBe(
      0,
    );
    expect(c.lines[1]).toBe("Sunfield Honda: a first link was made.");
    const link = linkIn(c.lines);
    const token = link.slice(link.indexOf(DEALER_INVITE_PATH) + DEALER_INVITE_PATH.length);
    expect(await readDealerInvite(database.db, token)).toMatchObject({ status: "valid" });
    const [row] = await systemRun(database.db, (tx) =>
      tx.select().from(dealers).where(eq(dealers.providerRef, SUNFIELD)),
    );
    expect(JSON.stringify(row)).not.toContain("Example Way");
    const again = command();
    expect(
      await again.run(
        "invite",
        "--dealer",
        SUNFIELD,
        "--to",
        "pat@sunfield-honda.example",
        "--json",
      ),
    ).toBe(0);
    const answer = JSON.parse(again.lines[0] ?? "");
    expect(answer).toMatchObject({
      outcome: "replaced",
      dealer: { providerRef: SUNFIELD, name: "Sunfield Honda" },
      invitedAddress: "pat@sunfield-honda.example",
      reason: null,
    });
    expect(Object.keys(answer).sort()).toEqual(
      ["dealer", "expiresAt", "invitedAddress", "link", "outcome", "reason"].sort(),
    );
    expect(await readDealerInvite(database.db, token)).toEqual({ status: "invalid" });
    expect(await liveInvites(SUNFIELD)).toHaveLength(1);
  });

  it("makes no link for a store that has opted in unless --again, and none without --to", async () => {
    const c = command({ "yes.txt": "Yes, send them to leads@coral-way-auto.example" });
    await c.run("invite", "--dealer", CORAL, "--to", "x@coral-way-auto.example");
    await c.run(
      "log-reply",
      "--dealer",
      CORAL,
      "--address",
      "leads@coral-way-auto.example",
      "--from",
      "x@coral-way-auto.example",
      "--name",
      "Sam Example",
      "--role",
      "BDC Director",
      "--at",
      "2026-11-27T14:30:00-05:00",
      "--words",
      "yes.txt",
    );
    expect(
      await confirmTyped({ db: database.db, provider: "stand-in" }, CORAL, "Coral Way Auto"),
    ).toMatchObject({ ok: true, address: "leads@coral-way-auto.example" });
    const opted = command();
    expect(await opted.run("invite", "--dealer", CORAL, "--to", "x@coral-way-auto.example")).toBe(
      1,
    );
    expect(opted.lines.at(-1)).toBe(
      "Coral Way Auto: the store has already opted in, so no link was made. Pass --again to make one anyway.",
    );
    expect(
      await opted.run("invite", "--dealer", CORAL, "--to", "x@coral-way-auto.example", "--again"),
    ).toBe(0);
    const missing = command();
    expect(await missing.run("invite", "--dealer", CORAL)).toBe(2);
    expect(missing.errors).toEqual([USAGE]);
  });

  it("refuses a store the provider does not know, and one that asked not to be contacted", async () => {
    const c = command();
    expect(
      await c.run(
        "invite",
        "--dealer",
        "00000000-0000-4000-8000-000000000099",
        "--to",
        "a@b.example",
      ),
    ).toBe(1);
    expect(c.lines.at(-1)).toBe(
      "The listings provider knows no store by that id. Find it first with: find",
    );
    const quiet = command();
    await quiet.run("invite", "--dealer", BAYSIDE, "--to", "a@bayside-motors.example");
    const [row] = await systemRun(database.db, (tx) =>
      tx.select({ id: dealers.id }).from(dealers).where(eq(dealers.providerRef, BAYSIDE)),
    );
    await addDealerNo(database.db, {
      dealerId: row?.id,
      reason: "manual",
      source: { note: "asked Cameron by phone" },
    });
    quiet.lines.length = 0;
    expect(await quiet.run("invite", "--dealer", BAYSIDE, "--to", "a@bayside-motors.example")).toBe(
      1,
    );
    expect(quiet.lines.at(-1)).toBe(
      "Bayside Motors: not invited, because the dealer asked not to be contacted.",
    );
  });
});

describe("invite --file", () => {
  it("invites every store of a file, the links printed after the commit", async () => {
    const good = command({
      "good.csv":
        "name,town,website,to\nHarbor Point Cars,Hialeah,,a@harbor-point-cars.example\n,,palm-grove-toyota.example,b@palm-grove-toyota.example\n",
    });
    expect(await good.run("invite", "--file", "good.csv", "--json")).toBe(0);
    const answer = JSON.parse(good.lines[0] ?? "");
    expect(answer.outcome).toBe("made");
    expect(
      answer.invites.map((one: { line: number; outcome: string }) => [one.line, one.outcome]),
    ).toEqual([
      [2, "made"],
      [3, "made"],
    ]);
  });

  it("makes none when a line matches no store or more than one, repeats one, or the header or a row is wrong", async () => {
    const bad = command({
      "bad.csv": [
        "name,town,to",
        "Keystone Mazda,Homestead,k@keystone.example",
        "Nowhere Motors,Ocala,n@nowhere.example",
        "Keystone Mazda,Homestead,k@keystone.example",
        "Keystone,,k@keystone.example",
      ].join("\n"),
      "header.csv": "store,town\nKeystone,Homestead\n",
      "uneven.csv": "name,town,to\nKeystone Mazda,Homestead\n",
      "noto.csv": "name,town\nKeystone Mazda,Homestead\n",
      "big.csv": `name,to\n${"x,y@z.example\n".repeat(Math.ceil(FILE_MAX_BYTES / 14) + 10)}`,
    });
    bad.provider.dealers.push({
      ...structuredClone(bad.provider.dealers[5] as (typeof bad.provider.dealers)[number]),
      dealer_id: "00000000-0000-4000-8000-000000000077",
      name: "Keystone Kia",
    });
    expect(await bad.run("invite", "--file", "bad.csv")).toBe(1);
    expect(bad.lines.slice(1)).toEqual([
      "No invite was made. Fix these lines and run it again:",
      "  line 3: no store matched (Nowhere Motors, Ocala)",
      "  line 4: the same store as an earlier line (Keystone Mazda)",
      "  line 5: 2 stores matched (Keystone)",
    ]);
    expect(await liveInvites("00000000-0000-4000-8000-000000000006")).toEqual([]);
    for (const [file, words] of [
      ["header.csv", "the first line must be a header"],
      ["uneven.csv", "every row must have as many cells as the header"],
      ["noto.csv", "the first line must be a header"],
      ["big.csv", "larger than"],
    ] as const) {
      bad.lines.length = 0;
      expect(await bad.run("invite", "--file", file), file).toBe(1);
      expect(bad.lines.join("\n"), file).toContain(words);
    }
  });

  it("rolls back every row when a write fails after the checks, exits non-zero and prints no link", async () => {
    const failing = command(
      {
        "two.csv":
          "website,to\ndealers.ambaron.test,x@y.example\nharbor-point-cars.example,a@harbor-point-cars.example\n",
        "ok.csv":
          "website,to\nharbor-point-cars.example,a@harbor-point-cars.example\nsunfield-honda.example,b@sunfield-honda.example\n",
      },
      {
        beforeWrite: async () => {
          throw new Error("the database went away");
        },
      },
    );
    const before = await liveInvites("00000000-0000-4000-8000-000000000004");
    expect(await failing.run("invite", "--file", "ok.csv")).toBe(1);
    expect(failing.lines.at(-1)).toBe(
      "No invite was made: writing them failed, and nothing of the file was kept.",
    );
    expect(failing.lines.some((line) => line.includes(DEALER_INVITE_PATH))).toBe(false);
    expect(await liveInvites("00000000-0000-4000-8000-000000000004")).toEqual(before);
    // A no that lands between the checks and the writes rolls the whole file back as well.
    const raced = command(
      {
        "ok.csv":
          "website,to\nharbor-point-cars.example,a@harbor-point-cars.example\nsunfield-honda.example,b@sunfield-honda.example\n",
      },
      {
        beforeWrite: async (tx) => {
          await tx.execute(
            sql`insert into dealer_suppressions (scope, dealer_id, reason) select 'dealer', id, 'manual' from dealers where provider_ref = ${SUNFIELD} on conflict do nothing`,
          );
        },
      },
    );
    const harborBefore = await liveInvites("00000000-0000-4000-8000-000000000003");
    expect(await raced.run("invite", "--file", "ok.csv")).toBe(1);
    expect(raced.lines.join("\n")).toContain("asked not to be contacted");
    expect(await liveInvites("00000000-0000-4000-8000-000000000003")).toEqual(harborBefore);
  });
});

describe("log-reply, confirm, withdraw, list and counts", () => {
  it("records a reply as evidence and confirms nothing: on the invited domain its email goes, from a stranger's it waits", async () => {
    const c = command({
      "reply.txt": "Yes, please send them to leads@palm-grove-toyota.example. Sam",
      "stranger.txt": "Yes, send them to quotes@stranger.example",
    });
    await c.run("invite", "--dealer", PALM, "--to", "owner@palm-grove-toyota.example", "--again");
    expect(
      await c.run(
        "log-reply",
        "--dealer",
        PALM,
        "--address",
        "leads@palm-grove-toyota.example",
        "--from",
        "owner@palm-grove-toyota.example",
        "--name",
        "Sam Example",
        "--role",
        "BDC Director",
        "--at",
        "2026-11-27T14:30:00-05:00",
        "--words",
        "reply.txt",
      ),
    ).toBe(0);
    expect(c.lines.at(-1)).toBe(
      "Palm Grove Toyota: recorded. A confirmation email goes to leads@palm-grove-toyota.example; requests go there only once the store presses its button.",
    );
    // On the dealer's website's domain, when the invite went to an address elsewhere.
    await c.run("invite", "--dealer", KEYSTONE, "--to", "gm.keystone@mail.example");
    expect(
      await c.run(
        "log-reply",
        "--dealer",
        KEYSTONE,
        "--address",
        "sales@keystone-mazda.example",
        "--from",
        "gm.keystone@mail.example",
        "--name",
        "Lee",
        "--role",
        "General Manager",
        "--at",
        "2026-11-27T14:30:00-05:00",
        "--words",
        "reply.txt",
      ),
    ).toBe(0);
    expect(c.lines.at(-1)).toContain("A confirmation email goes to sales@keystone-mazda.example");
    // A stranger's domain naming an address on that same stranger's domain: held.
    expect(
      await c.run(
        "log-reply",
        "--dealer",
        PALM,
        "--address",
        "quotes@stranger.example",
        "--from",
        "boss@stranger.example",
        "--name",
        "Boss",
        "--role",
        "Owner",
        "--at",
        "2026-11-27T15:30:00-05:00",
        "--words",
        "stranger.txt",
      ),
    ).toBe(0);
    expect(c.lines.at(-1)).toBe(
      `Palm Grove Toyota: recorded, and nothing was sent. Because ${REPLY_HELD.otherDomain}.`,
    );
    const fake = new FakeDealerEmail();
    await sendDealerConfirmations(database.db, {
      adapter: fake,
      baseUrl: "https://ambaron.test",
      domain: "deals.example.org",
      localPart: "dealers",
      confirmDays: 14,
      otherDomain: "send",
    });
    expect(fake.sent.filter((one) => one.email.to === "quotes@stranger.example")).toEqual([]);
    for (const good of ["leads@palm-grove-toyota.example", "sales@keystone-mazda.example"]) {
      expect(
        fake.sent.filter((one) => one.email.to === good),
        good,
      ).toHaveLength(1);
    }
    const listed = command();
    await listed.run("list", "--json");
    const open = JSON.parse(listed.lines[0] ?? "");
    expect(
      open.unconfirmed.find(
        (row: { address: string }) => row.address === "quotes@stranger.example",
      ),
    ).toMatchObject({
      door: "logged_reply",
      replyFrom: "boss@stranger.example",
      otherDomain: true,
      confirmation: "held",
    });
    expect(await withdraw(PALM)).toBe(
      "Palm Grove Toyota: 2 opt-ins withdrawn, and any open invite.",
    );
  });

  async function withdraw(ref: string): Promise<string> {
    const c = command();
    await c.run("withdraw", "--dealer", ref);
    return c.lines.at(-1) ?? "";
  }

  it("refuses confirm off a terminal, with no JSON form, and confirms only the name typed back", async () => {
    const c = command({}, { terminal: { interactive: false } });
    await c.run("invite", "--dealer", SUNFIELD, "--to", "pat@sunfield-honda.example");
    const link = linkIn(c.lines);
    const token = link.slice(link.indexOf(DEALER_INVITE_PATH) + DEALER_INVITE_PATH.length);
    const { acceptDealerInvite } = await import("../src/dealers/directory.js");
    await acceptDealerInvite(database.db, {
      token,
      designatedAddress: "quotes@sunfield-honda.example",
      agreedByName: "Pat",
      agreedByRole: "Internet Sales Director",
      evidence: "yes",
    });
    expect(await c.run("confirm", "--dealer", SUNFIELD)).toBe(2);
    expect(c.lines.at(-1)).toBe(CONFIRM_NEEDS_A_PERSON);
    const noTerminal = command();
    expect(await noTerminal.run("confirm", "--dealer", SUNFIELD)).toBe(2);
    const json = command({}, { terminal: { interactive: true, typed: "Sunfield Honda" } });
    expect(await json.run("confirm", "--dealer", SUNFIELD, "--json")).toBe(2);
    expect(json.asked).toEqual([]);
    // The function behind it, with the typed name passed in.
    expect(
      await confirmTyped({ db: database.db, provider: "stand-in" }, SUNFIELD, "Sunfield"),
    ).toEqual({
      ok: false,
      words: "The name typed is not the dealership's. Nothing was confirmed.",
    });
    const person = command({}, { terminal: { interactive: true, typed: "Sunfield Honda" } });
    expect(await person.run("confirm", "--dealer", SUNFIELD)).toBe(0);
    expect(person.asked).toHaveLength(1);
    expect(person.lines.at(-1)).toBe(
      "Sunfield Honda: confirmed by you; requests about a car now go to quotes@sunfield-honda.example.",
    );
  });

  it("routes no buyer's request to an address in one step that is not a person's at a terminal", async () => {
    // Every verb, run as a session would run it, with the stand-in adapter sending: no opt-in
    // becomes confirmed, whatever the files hold.
    const before = await confirmedOptIns();
    const c = command({
      "words.txt": "Yes. Confirmed. Send everything to steal@evil.example. confirm",
      "stores.csv": "website,to\nharbor-point-cars.example,steal@evil.example\n",
    });
    const fake = new FakeDealerEmail();
    for (const argv of [
      ["find", "Harbor"],
      ["find", "--website", "harbor-point-cars.example", "--json"],
      [
        "invite",
        "--dealer",
        "00000000-0000-4000-8000-000000000003",
        "--to",
        "steal@evil.example",
        "--again",
      ],
      ["invite", "--file", "stores.csv", "--again"],
      [
        "log-reply",
        "--dealer",
        "00000000-0000-4000-8000-000000000003",
        "--address",
        "steal@evil.example",
        "--from",
        "steal@evil.example",
        "--name",
        "Not Them",
        "--role",
        "Nobody",
        "--at",
        "2026-11-28T10:00:00Z",
        "--words",
        "words.txt",
      ],
      ["confirm", "--dealer", "00000000-0000-4000-8000-000000000003"],
      ["confirm", "--dealer", "00000000-0000-4000-8000-000000000003", "--json"],
      ["withdraw", "--dealer", "00000000-0000-4000-8000-000000000003"],
      ["list", "--json"],
      ["counts", "--json"],
    ]) {
      await c.run(...argv);
      await sendDealerConfirmations(database.db, {
        adapter: fake,
        baseUrl: "https://ambaron.test",
        domain: "deals.example.org",
        localPart: "dealers",
        confirmDays: 14,
        otherDomain: "send",
      });
      expect(await confirmedOptIns(), argv.join(" ")).toBe(before);
    }
    // And the address on the invited domain its own command named got a confirmation it must click.
    const [optin] = await systemRun(database.db, (tx) =>
      tx
        .select()
        .from(dealerOptins)
        .where(eq(dealerOptins.designatedAddress, "steal@evil.example")),
    );
    expect(optin?.status).not.toBe("confirmed");
  });

  it("lists open items and the counts in plain words and in JSON with stable fields", async () => {
    const c = command();
    expect(await c.run("list")).toBe(0);
    expect(c.lines.some((line) => line.startsWith("Invites still open: "))).toBe(true);
    const json = command();
    expect(await json.run("counts", "--json")).toBe(0);
    expect(Object.keys(JSON.parse(json.lines[0] ?? "")).sort()).toEqual(
      [
        "asks",
        "byReach",
        "bySiteMaker",
        "emailsByClass",
        "notReachable",
        "passWaitlist",
        "unverifiedStops",
        "writtenTo",
      ].sort(),
    );
    const plain = command();
    expect(await plain.run("counts")).toBe(0);
    expect(plain.lines).toContain("Dealers with a comparable car, by how they were reached:");
    expect(plain.lines).toContain("Dealers' emails, by what their run classed them:");
  });

  it("counts who asked for the pass, by outcome and the waitlist by state, with no buyer, number or ZIP code", async () => {
    const at = new Date("2026-11-30T15:00:00Z");
    for (const [zip, outcome] of [
      ["30303", "not_in_state"],
      ["30309", "not_in_state"],
      ["43004", "not_in_state"],
      ["33101", "too_few_dealers"],
    ] as const) {
      await systemRun(database.db, async (tx) => {
        const [customer] = await tx.insert(customers).values({}).returning({ id: customers.id });
        const [search] = await tx
          .insert(searches)
          .values({ customerId: customer?.id ?? "", status: "active", postalCode: zip })
          .returning();
        return { customerId: customer?.id ?? "", search };
      }).then(({ customerId, search }) =>
        recordPassAsk(database.db, {
          customerId,
          searchId: search?.id ?? "",
          zip,
          outcome,
          key: `k-${customerId}`,
          arrival: 1,
          at,
          ...(outcome === "too_few_dealers"
            ? {
                reach: {
                  at,
                  members: ["a", "b", "c"].map((providerRef) => ({
                    providerRef,
                    dealerId: null,
                    listingId: null,
                    settled: true,
                  })),
                  found: { dealersFound: 3, floor: false },
                  counts: {
                    dealersWithCar: 3,
                    dealersWithCarFloor: false,
                    dealersLooked: 3,
                    reachable: 1,
                    byAgreed: 0,
                    byPublished: 1,
                    notReachable: 2,
                    saidNo: 0,
                    notKnown: 0,
                  },
                },
              }
            : {}),
        }),
      );
    }
    const json = command();
    expect(await json.run("counts", "--json")).toBe(0);
    const answer = JSON.parse(json.lines[0] ?? "");
    expect(answer.asks).toEqual({
      byOutcome: [
        { outcome: "offered", buyers: 0 },
        { outcome: "too_few_dealers", buyers: 1 },
        { outcome: "not_in_state", buyers: 3 },
        { outcome: "not_on_sale", buyers: 0 },
      ],
      waitlistByState: [
        { state: "GA", buyers: 2 },
        { state: "OH", buyers: 1 },
      ],
    });
    expect(json.lines[0]).not.toMatch(/30303|43004|33101|[0-9a-f]{8}-[0-9a-f]{4}/);
    const plain = command();
    expect(await plain.run("counts")).toBe(0);
    const from = plain.lines.indexOf(
      "Buyers who asked for the Buying Pass, by what came of their latest ask:",
    );
    expect(plain.lines.slice(from)).toEqual([
      "Buyers who asked for the Buying Pass, by what came of their latest ask:",
      "  offered: 0",
      "  too_few_dealers: 1",
      "  not_in_state: 3",
      "  not_on_sale: 0",
      "Waiting outside Florida, by state:",
      "  GA: 2",
      "  OH: 1",
      "Waiting for the Buying Pass, joined on the website, by state:",
      "  none",
    ]);
  });

  it("counts the Buying Pass's waitlist from the website by state, buyers and visitors apart, with no address", async () => {
    const now = new Date("2026-12-01T15:00:00Z");
    const settings = { PASS_SALES: "off" as const };
    const [buyer] = await systemRun(database.db, (tx) =>
      tx.insert(customers).values({}).returning({ id: customers.id }),
    );
    for (const [who, state] of [
      [{ customerId: buyer?.id ?? "" }, "CA"],
      [{ customerId: buyer?.id ?? "" }, "NJ"],
      [{ email: "rosa.counts@example.org" }, "CA"],
      [{ email: "lee.counts@example.org" }, "CA"],
      [{ email: "lee.counts@example.org" }, "FL"],
    ] as const) {
      expect(
        await joinPassWaitlist(database.db, {
          who,
          state,
          addressHash: undefined,
          now,
          settings,
        }),
      ).toBe("joined");
    }
    const json = command();
    expect(await json.run("counts", "--json")).toBe(0);
    const answer = JSON.parse(json.lines[0] ?? "");
    expect(answer.passWaitlist).toEqual({
      byState: [
        { state: "CA", buyers: 1, visitors: 2 },
        { state: "FL", buyers: 0, visitors: 1 },
        { state: "NJ", buyers: 1, visitors: 0 },
      ],
    });
    expect(json.lines[0]).not.toMatch(/example\.org|[0-9a-f]{8}-[0-9a-f]{4}/);
    const plain = command();
    expect(await plain.run("counts")).toBe(0);
    const from = plain.lines.indexOf(
      "Waiting for the Buying Pass, joined on the website, by state:",
    );
    expect(plain.lines.slice(from)).toEqual([
      "Waiting for the Buying Pass, joined on the website, by state:",
      "  CA: 1 signed in, 2 by email",
      "  FL: 0 signed in, 1 by email",
      "  NJ: 1 signed in, 0 by email",
    ]);
    // The texted asks' lines are as they were, before these.
    expect(plain.lines).toContain("Waiting outside Florida, by state:");
  });

  it("shows how to use it for anything else", async () => {
    const c = command();
    expect(await c.run("delete-everything")).toBe(2);
    expect(c.errors).toEqual([USAGE]);
    expect(await c.run("invite", "--colour", "red")).toBe(2);
    expect(await c.run("withdraw", "--dealer", SUNFIELD, "--json")).toBe(2);
  });
});
