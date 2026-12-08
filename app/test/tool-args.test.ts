// What the real model sends for a tool argument it has nothing for, and what a run does
// when the buyer's text got no answer. The argument objects below are copied from the first run of
// the test conversations on the real models (2026-11-15), where every optional id came
// back as the all-zeros id. The scripted models in the other tests leave an optional
// argument out, which is why none of them ever met this.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTACT_CARD_LINE } from "../src/actions/outbox.js";
import {
  declareForStrictMode,
  flatShape,
  PLACEHOLDER_ID,
  readArguments,
} from "../src/agent/arguments.js";
import { OpenAIModel } from "../src/agent/models/openai.js";
import { call, type Script } from "../src/agent/models/scripted.js";
import { DONE_TEXT, NOTHING_SAID_TEXT } from "../src/agent/runner.js";
import { executeTool, type ToolContext, toolActs, toolsFor } from "../src/agent/tools.js";
import type { Database } from "../src/db/client.js";
import { actions, events, runs, type Trust, tasks } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import {
  byBuyerText,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  paymentArgs,
  replyOnce,
  type Turn,
  toolOutputs,
} from "./helpers.js";

const ZERO = "00000000-0000-0000-0000-000000000000";
// "alert" is among them, so the two tools of an alert run are walked like every other.
const TRUSTS: Trust[] = ["customer", "third_party", "system", "alert"];
/** The payment tool is offered only with PAY_ON_BEHALF on, and it is checked here too. */
const ON = { payOnBehalf: true };

/** Every tool any run is offered, once each. */
const ALL = [
  ...new Map(
    TRUSTS.flatMap((trust) => toolsFor(trust, ON)).map((spec) => [spec.name, spec]),
  ).values(),
];

/** A tool with the kinds of run that may use it. Only the trust and the setting are read before the arguments are checked. */
const contextFor = (name: string) =>
  ({
    trust: TRUSTS.find((trust) => toolsFor(trust, ON).some((spec) => spec.name === name)),
    payOnBehalf: true,
  }) as ToolContext;

function optionalsOf(parameters: Record<string, unknown>): [string, Record<string, unknown>][] {
  const shape = flatShape(parameters);
  if (!shape) {
    throw new Error("not a flat object");
  }
  return Object.entries(shape.properties).filter(([key]) => !shape.required.includes(key));
}

describe("how an optional argument is declared to the model", () => {
  it("requires every argument and lets an optional one be null, for every tool", () => {
    expect(ALL.map((spec) => spec.name).sort()).toEqual([
      "accept_quote",
      "add_car",
      "answer_dealer",
      "ask_dealer",
      // Step 4: shops.
      "ask_to_call_shops",
      "call_dealer",
      "car_details",
      // Step 4: owner agent.
      "car_recalls",
      "change_search",
      // Step 4: owner agent.
      "check_estimate",
      "compare_cars",
      "create_task",
      "deal_fell_through",
      "end_buying_pass",
      "end_search",
      "explain_pass_refund",
      // Step 4: shops.
      "find_shops",
      "list_cars",
      // Step 4: owner agent.
      "loan_math",
      "manage_plan",
      // Step 4: owner agent.
      "note_estimate",
      "out_the_door",
      "pause_search",
      "propose_payment",
      "redeem_free_quarter",
      "remember_observation",
      "remove_car",
      // Step 4: owner agent.
      "renewal_dates",
      "reply_to_customer",
      "resume_search",
      "save_search",
      // Step 4: owner agent.
      "savings_tally",
      "send_alert",
      "send_dealer_plan",
      "send_nothing",
      // Step 4: owner alerts.
      "set_renewal",
      // End of step 4: owner alerts.
      "show_matches",
      "show_quotes",
      // Step 4: owner agent.
      "show_shop_quotes",
      "start_buying_pass",
      "text_dealer",
      "turn_off_texts",
      "update_card",
    ]);
    for (const spec of ALL) {
      // One flat object of plain values. A tool with an object or a list inside its
      // arguments must first teach src/agent/arguments.ts to go deeper.
      const shape = flatShape(spec.parameters);
      expect(shape, spec.name).toBeDefined();
      const declared = declareForStrictMode(spec.parameters) as {
        properties: Record<string, { type?: unknown; enum?: unknown[] }>;
        required: string[];
        additionalProperties: unknown;
      };
      expect(declared.additionalProperties, spec.name).toBe(false);
      expect(declared.required, spec.name).toEqual(Object.keys(declared.properties));
      for (const [key, property] of Object.entries(declared.properties)) {
        const optional = !shape?.required.includes(key);
        const types = Array.isArray(property.type) ? property.type : [property.type];
        expect(types.includes("null"), `${spec.name}.${key}`).toBe(optional);
      }
    }
  });

  it("keeps the tool's own schema as it was", () => {
    const spec = ALL.find((tool) => tool.name === "create_task");
    const before = JSON.stringify(spec?.parameters);
    declareForStrictMode(spec?.parameters ?? {});
    expect(JSON.stringify(spec?.parameters)).toBe(before);
    expect(spec?.parameters.required).toEqual(["title"]);
  });

  it("lets null into a list of allowed values, and wraps what has no type of its own", () => {
    const declared = declareForStrictMode({
      type: "object",
      properties: {
        kind: { type: "string", enum: ["a", "b"] },
        either: { anyOf: [{ type: "string" }, { type: "number" }] },
        must: { type: "string" },
      },
      required: ["must"],
    }) as { properties: Record<string, unknown> };
    expect(declared.properties.kind).toEqual({ type: ["string", "null"], enum: ["a", "b", null] });
    expect(declared.properties.either).toEqual({
      anyOf: [{ anyOf: [{ type: "string" }, { type: "number" }] }, { type: "null" }],
    });
    expect(declared.properties.must).toEqual({ type: "string" });
  });

  it("sends a schema it cannot read as it is, and does not fail the request", () => {
    expect(declareForStrictMode({})).toEqual({});
    const nested = { type: "object", properties: { inner: { type: "object" } } };
    expect(declareForStrictMode(nested)).toBe(nested);
  });

  it("is what the OpenAI client sends, with no strict flag of its own", async () => {
    let body: { tools: Record<string, unknown>[] } | undefined;
    const model = new OpenAIModel({
      apiKey: "test-key",
      fetch: (async (_url: unknown, init?: RequestInit) => {
        body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ status: "completed", output: [] }), { status: 200 });
      }) as typeof fetch,
    });
    await model.respond({
      model: "gpt-6.1-sol",
      system: "",
      messages: [],
      tools: toolsFor("customer"),
    });
    const sent = body?.tools.find((tool) => tool.name === "create_task");
    expect(sent).not.toHaveProperty("strict");
    const parameters = sent?.parameters as {
      required: string[];
      properties: Record<string, { type: unknown; description?: string }>;
    };
    expect(parameters.required).toEqual(["title", "due_at"]);
    expect(parameters.properties.title?.type).toBe("string");
    expect(parameters.properties.due_at?.type).toEqual(["string", "null"]);
    // Each optional argument says when it is null, so the model is not left to guess.
    expect(parameters.properties.due_at?.description).toMatch(/null/i);
    const show = body?.tools.find((tool) => tool.name === "show_matches")?.parameters as {
      required: string[];
      properties: Record<string, { type: unknown }>;
    };
    expect(show.required).toEqual(["search_id", "count"]);
    expect(show.properties.count?.type).toEqual(["integer", "null"]);
  });
});

describe("how an argument the model had nothing for is read", () => {
  const schema = {
    type: "object",
    properties: {
      id: { type: "string", format: "uuid" },
      other_id: { type: "string", format: "uuid" },
      note: { type: "string" },
      flag: { type: "boolean" },
      title: { type: "string" },
    },
    required: ["id", "title"],
  };
  const REAL = "139a7eb8-e30f-4e3d-903f-c0445a77241f";

  it("takes null, a blank and the all-zeros id as absent, for an optional argument only", () => {
    expect(PLACEHOLDER_ID).toBe(ZERO);
    expect(
      readArguments(schema, { id: REAL, title: "x", other_id: ZERO, note: "  ", flag: null }),
    ).toEqual({ ok: true, value: { id: REAL, title: "x" } });
    expect(readArguments(schema, { id: REAL, title: "x", other_id: null, note: "" })).toEqual({
      ok: true,
      value: { id: REAL, title: "x" },
    });
  });

  it("keeps everything else as the model gave it, and guesses at no other placeholder", () => {
    const given = { id: REAL, title: "x", other_id: REAL, note: "Not specified", flag: false };
    expect(readArguments(schema, given)).toEqual({ ok: true, value: given });
    // The zeros are a placeholder only where an id belongs.
    expect(readArguments(schema, { id: REAL, title: "x", note: ZERO })).toEqual({
      ok: true,
      value: { id: REAL, title: "x", note: ZERO },
    });
  });

  it("refuses a required id that is all zeros, in fixed words, and puts nothing in its place", () => {
    expect(readArguments(schema, { id: ZERO, title: "x" })).toEqual({
      ok: false,
      error:
        "id was the all-zeros placeholder, which is never a real id. Give an id from what you know or from a tool's answer, or do not use this tool.",
    });
  });

  it("takes the all-zeros id given for a choice of fixed values as absent, and drops it from a list of them", () => {
    const answer = ALL.find((tool) => tool.name === "answer_dealer")?.parameters ?? {};
    const thread = REAL;
    expect(
      readArguments(answer, {
        thread,
        payment: ZERO,
        trade_in: ` ${ZERO} `,
        programs: ["military", ZERO],
      }),
    ).toEqual({ ok: true, value: { thread, programs: ["military"] } });
    // A real choice is kept as given.
    expect(readArguments(answer, { thread, payment: "cash" })).toEqual({
      ok: true,
      value: { thread, payment: "cash" },
    });
  });

  it("leaves a required argument that is null or blank for the tool's schema to refuse", () => {
    const given = { id: null, title: "  " };
    expect(readArguments(schema, given)).toEqual({ ok: true, value: given });
  });

  it("never adds an argument that was left out", () => {
    expect(readArguments(schema, { title: "x" })).toEqual({ ok: true, value: { title: "x" } });
    expect(readArguments(schema, "not an object")).toEqual({ ok: true, value: "not an object" });
  });
});

describe("every tool's arguments go through that one step", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        return sourceFiles(path);
      }
      return path.endsWith(".ts") ? [path] : [];
    });
  }
  const files = sourceFiles(join(root, "src")).map((path) => ({
    name: relative(root, path).replaceAll("\\", "/"),
    text: readFileSync(path, "utf8"),
  }));

  it("applies a tool's schema in one place only, straight after the step", () => {
    // A second place that checked a tool's arguments could be reached past the step.
    const appliers = files
      .filter((file) => /\.args\.(safeParse|parse|safeParseAsync|parseAsync)\(/.test(file.text))
      .map((file) => file.name);
    expect(appliers).toEqual(["src/agent/tools.ts"]);
    const tools = files.find((file) => file.name === "src/agent/tools.ts")?.text ?? "";
    expect(tools.match(/\.args\.safeParse\(/g)).toHaveLength(1);
    expect(tools).toContain("def.args.safeParse(read.value)");
    expect(tools).toMatch(/const read = readArguments\(PARAMETERS\.get\(def\.name\)/);
    // And only that place runs a tool.
    const runners = files.filter((file) => /\bdef\.run\(/.test(file.text)).map((file) => file.name);
    expect(runners).toEqual(["src/agent/tools.ts"]);
  });

  it("reads null, a blank and the all-zeros id as absent for every optional argument of every tool", async () => {
    let checked = 0;
    const seen: string[] = [];
    for (const spec of ALL) {
      const ctx = contextFor(spec.name);
      // A tool whose every argument is optional runs on nothing at all: what matters for it is
      // that the value given answers as nothing given does.
      const noneRequired = (flatShape(spec.parameters)?.required ?? []).length === 0;
      const asIfNothing = noneRequired ? await executeTool(ctx, spec.name, "{}") : undefined;
      for (const [key, property] of optionalsOf(spec.parameters)) {
        const nothings: unknown[] = [null];
        if (property.type === "string") {
          nothings.push("", "   ");
        }
        if (property.format === "uuid") {
          nothings.push(ZERO);
        }
        for (const nothing of nothings) {
          // Nothing else is given, so the tool's schema refuses the call for its missing
          // required arguments and no tool runs. What matters is that it does not complain
          // about this one: it never saw it.
          const output = await executeTool(ctx, spec.name, JSON.stringify({ [key]: nothing }));
          const label = `${spec.name}.${key} = ${JSON.stringify(nothing)}`;
          if (noneRequired) {
            expect(output, label).toEqual(asIfNothing);
          } else {
            expect(String(output.error), label).toMatch(/^invalid arguments: /);
          }
          expect(String(output.error), label).not.toContain(`at ${key}`);
          checked += 1;
        }
        seen.push(`${spec.name}.${key}`);
        // The check above can tell: a value of the wrong kind is complained about.
        const wrong = await executeTool(ctx, spec.name, JSON.stringify({ [key]: [1] }));
        expect(String(wrong.error), `${spec.name}.${key}`).toContain(`at ${key}`);
      }
    }
    // Every optional argument there is: two optional arguments are ids today (start_buying_pass's
    // search and show_quotes's thread), so the all-zeros id is tried only where one belongs, and a
    // new optional id is tried here the day it is added. The search tools' fields are each
    // optional, and each is tried.
    expect(seen.sort()).toEqual([
      "add_car.make",
      "add_car.model",
      "add_car.vin",
      "add_car.year",
      "answer_dealer.payment",
      "answer_dealer.programs",
      "answer_dealer.trade_in",
      // Step 4: owner agent.
      "ask_to_call_shops.when",
      "change_search.body_types",
      "change_search.clear_fields",
      "change_search.colors",
      "change_search.drivetrains",
      "change_search.exclude_colors",
      "change_search.exclude_previous_use",
      "change_search.features",
      "change_search.fuel_types",
      "change_search.inventory",
      "change_search.makes",
      "change_search.miles_max",
      "change_search.models",
      "change_search.postal_code",
      "change_search.price_max",
      "change_search.radius_miles",
      "change_search.transmissions",
      "change_search.trims",
      "change_search.wishes",
      "change_search.year_max",
      "change_search.year_min",
      "create_task.due_at",
      // Step 4: shops.
      "find_shops.zip",
      // Step 4: owner agent.
      "loan_math.fees",
      "loan_math.new_months",
      "loan_math.new_rate",
      "out_the_door.plate",
      "save_search.body_types",
      "save_search.colors",
      "save_search.drivetrains",
      "save_search.exclude_colors",
      "save_search.exclude_previous_use",
      "save_search.features",
      "save_search.fuel_types",
      "save_search.inventory",
      "save_search.makes",
      "save_search.miles_max",
      "save_search.models",
      "save_search.price_max",
      "save_search.radius_miles",
      "save_search.transmissions",
      "save_search.trims",
      "save_search.wishes",
      "save_search.year_max",
      "save_search.year_min",
      // Step 4: owner alerts.
      "set_renewal.date",
      // End of step 4: owner alerts.
      "show_matches.count",
      "show_quotes.thread",
      "start_buying_pass.search",
    ]);
    // Null for each, a blank and spaces as well for the twelve that are text (out_the_door's plate
    // and answer_dealer's payment and trade_in among them: a list of allowed words is text to the
    // model; add_car's VIN, make and model), and the all-zeros id for the two optional ids,
    // start_buying_pass's search and show_quotes's thread. Step 4 adds two texts: set_renewal's
    // date (owner alerts) and find_shops's zip (shops), and the owner agent three more:
    // ask_to_call_shops's when, and loan_math's new rate and fees.
    expect(checked).toBe(seen.length + 2 * 17 + 2);
  });

  it("refuses the all-zeros id for every required id of every tool, before the tool runs", async () => {
    const checked: string[] = [];
    for (const spec of ALL) {
      const shape = flatShape(spec.parameters);
      for (const key of shape?.required ?? []) {
        if (shape?.properties[key]?.format !== "uuid") {
          continue;
        }
        const output = await executeTool(
          contextFor(spec.name),
          spec.name,
          JSON.stringify({ [key]: ZERO }),
        );
        expect(output, `${spec.name}.${key}`).toEqual({
          ok: false,
          error: `${key} was the all-zeros placeholder, which is never a real id. Give an id from what you know or from a tool's answer, or do not use this tool.`,
        });
        checked.push(`${spec.name}.${key}`);
      }
    }
    // The search tools each take a required id. The ids of send_alert are a list,
    // checked under "ids inside a list" below.
    expect(checked.sort()).toEqual([
      "accept_quote.thread",
      "answer_dealer.thread",
      "ask_dealer.thread",
      "call_dealer.thread",
      "car_details.listing_id",
      // Step 4: owner agent.
      "car_recalls.car_id",
      "change_search.search_id",
      "end_search.search_id",
      // Step 4: shops.
      "find_shops.car_id",
      // Step 4: owner agent.
      "loan_math.car_id",
      "out_the_door.listing_id",
      "pause_search.search_id",
      "remove_car.car_id",
      "resume_search.search_id",
      // Step 4: owner alerts.
      "set_renewal.car_id",
      // End of step 4: owner alerts.
      "show_matches.search_id",
      "text_dealer.thread",
    ]);
  });
});

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database?.close();
});
const lastOutputs = (h: Harness) => toolOutputs(h.model.requests.at(-1) as never);

/** The model makes these calls one turn after another, whatever comes back, and then stops. */
const inTurn =
  (...steps: ((outputs: Record<string, unknown>[]) => ReturnType<typeof call>)[]): Turn =>
  (_request, outputs) => {
    const step = steps[outputs.length];
    return step ? [step(outputs)] : undefined;
  };

describe("the argument objects the real model sent, each now doing what was meant", () => {
  it("propose_payment, in the shape the real model is given, asks for the buyer's tap", async () => {
    const ASK = "can you pay halo nails $45 for my gel mani";
    const h = harness(database, {
      script: byBuyerText({
        [ASK]: inTurn(() => call("propose_payment", JSON.parse(paymentArgs()))),
      }),
    });
    const phone = newPhone();
    await h.text(phone, ASK);
    expect(lastOutputs(h)[0]).toMatchObject({ ok: true, status: "waiting_for_buyer_approval" });
    expect(h.messaging.bodies(phone)[0]).toMatch(/^Pay \$45\.00 to Halo Nails\?\n/);
    const scope = await h.scopeFor(phone);
    const [payment] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "payment.make")),
    );
    expect(payment).toMatchObject({ status: "awaiting_approval" });
    expect(payment?.payload).toEqual({
      amountCents: 4500,
      payee: "Halo Nails",
      reason: "a gel manicure",
    });
  });

  it("refuses propose_payment, offered or not, while PAY_ON_BEHALF is off", async () => {
    const ASK = "can you pay halo nails $45 for my gel mani";
    const h = harness(database, {
      settings: { PAY_ON_BEHALF: "off" },
      script: byBuyerText({
        [ASK]: inTurn(() => call("propose_payment", JSON.parse(paymentArgs()))),
      }),
    });
    const phone = newPhone();
    await h.text(phone, ASK);
    expect(h.model.requests[0]?.tools.map((tool) => tool.name)).not.toContain("propose_payment");
    expect(lastOutputs(h)[0]).toEqual({
      ok: false,
      error: 'the tool "propose_payment" is not available in this run',
    });
    const scope = await h.scopeFor(phone);
    expect(
      await scope.run((tx) => tx.select().from(actions).where(eq(actions.kind, "payment.make"))),
    ).toEqual([]);
    expect(h.messaging.bodies(phone)).toEqual([]);
  });

  it("takes null the same way for a time, which is what the model is now asked to send", async () => {
    const TELL = "remind me to buy shampoo";
    const h = harness(database, {
      script: byBuyerText({
        [TELL]: inTurn(() => call("create_task", { title: "Buy shampoo", due_at: null })),
      }),
    });
    const phone = newPhone();
    await h.text(phone, TELL);
    expect(lastOutputs(h)[0]).toMatchObject({ ok: true });
    const scope = await h.scopeFor(phone);
    const [task] = await scope.run((tx) => tx.select().from(tasks));
    expect(task).toMatchObject({ title: "Buy shampoo", dueAt: null });
  });

  it("refuses draft_reply's body when the model sends null or a blank, before the tool runs", async () => {
    // A dealer's run's one required text: null and "" are the schema's to refuse, and the tool
    // never runs. Spaces pass the schema and are refused by code's check of the draft as empty.
    const ctx = {
      trust: "dealer",
      payOnBehalf: false,
      toolErrors: [],
      scope: {
        customerId: "none",
        run: async () => {
          throw new Error("a tool reached the database");
        },
      },
    } as unknown as ToolContext;
    for (const body of [null, ""]) {
      const output = await executeTool(ctx, "draft_reply", JSON.stringify({ body }));
      expect(String(output.error), JSON.stringify(body)).toMatch(/^invalid arguments: .*at body/s);
    }
    const spaces = await executeTool(ctx, "draft_reply", JSON.stringify({ body: "   " }));
    // With no dealer's run behind it, the tool's own first check answers.
    expect(spaces).toEqual({
      ok: false,
      error: "this tool cannot be used in this run. Nothing was done.",
    });
  });
});

describe("a run the buyer's own text started never ends with nothing said to them", () => {
  const silent = (database: Database, script: Parameters<typeof harness>[1]) =>
    harness(database, { ...script, nothingSaidLine: true });

  it("sends the fixed line when a tool failed and the model stopped, as in the report's conversation 10", async () => {
    const TELL = "pay my nail place for thursday";
    const h = silent(database, {
      script: byBuyerText({
        // A payee that cleans to nothing, so the tool refuses for a reason of its own.
        [TELL]: inTurn(() =>
          call("propose_payment", { amount_cents: 4500, payee: "{{}}", reason: "nails" }),
        ),
      }),
    });
    const phone = newPhone();
    await h.text(phone, TELL);

    expect(lastOutputs(h)[0]).toMatchObject({ ok: false });
    expect(h.messaging.bodies(phone)).toEqual([NOTHING_SAID_TEXT]);
    expect(NOTHING_SAID_TEXT).toBe(
      "Sorry, I could not do that. Could you say it again another way?",
    );
    const scope = await h.scopeFor(phone);
    // Recorded before it was sent, as a notice, like the other texts code writes.
    const [text] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "message.send")),
    );
    expect(text).toMatchObject({ status: "sent" });
    expect(text?.payload).toMatchObject({ body: NOTHING_SAID_TEXT, notice: true });
    const [run] = await scope.run((tx) => tx.select().from(runs));
    expect(run?.outcome).toContain("nothing was said to the buyer, so a fixed line was sent");
    expect(text?.runId).toBe(run?.id);
  });

  it("sends it when the model does nothing at all", async () => {
    const h = silent(database, { script: [] });
    const phone = newPhone();
    await h.text(phone, "hello?");
    expect(h.messaging.bodies(phone)).toEqual([NOTHING_SAID_TEXT]);
  });

  it("says it is done, and not that it could not, when every tool the run called worked", async () => {
    const TELL = "hi its maya";
    const h = silent(database, {
      script: byBuyerText({
        [TELL]: inTurn(() => call("update_card", { field: "name", value: "Maya" })),
      }),
    });
    const phone = newPhone();
    await h.text(phone, TELL);
    expect(lastOutputs(h)).toEqual([{ ok: true }]);
    expect(DONE_TEXT).toBe("Got it, that is done.");
    expect(h.messaging.bodies(phone)).toEqual([DONE_TEXT]);
    const scope = await h.scopeFor(phone);
    const [text] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "message.send")),
    );
    expect(text?.payload).toMatchObject({ body: DONE_TEXT, notice: true });
  });

  it("says it could not when one tool worked and another failed", async () => {
    const TELL = "im maya, and pay my nail place for thursday";
    const h = silent(database, {
      script: byBuyerText({
        [TELL]: inTurn(
          () => call("update_card", { field: "name", value: "Maya" }),
          // A payee that cleans to nothing, so the tool refuses it.
          () => call("propose_payment", { amount_cents: 4500, payee: "{{}}", reason: "nails" }),
        ),
      }),
    });
    const phone = newPhone();
    await h.text(phone, TELL);
    expect(lastOutputs(h).map((output) => output.ok)).toEqual([true, false]);
    expect(h.messaging.bodies(phone)).toEqual([NOTHING_SAID_TEXT]);
  });

  it("does not share the contact card in a run that needed a fixed line, and shares it on the buyer's next text", async () => {
    const CHAT = "3f2b8c1e-5d47-4a9b-8e6f-1c2d3e4f5a6b";
    const TELL = "hi its maya";
    const h = harness(database, {
      nothingSaidLine: true,
      contactCard: true,
      script: byBuyerText(
        { [TELL]: inTurn(() => call("update_card", { field: "name", value: "Maya" })) },
        inTurn(() => call("reply_to_customer", { text: "Hi Maya!", finished: true })),
      ),
    });
    const phone = newPhone();
    await h.text(phone, TELL, { chatId: CHAT });
    // One text, and no card: a card and its line on top of this would be two texts from
    // code about nothing the buyer asked.
    expect(h.messaging.bodies(phone)).toEqual([DONE_TEXT]);
    expect(h.messaging.cardAttempts).toBe(0);
    const scope = await h.scopeFor(phone);
    const shares = () =>
      scope.run((tx) => tx.select().from(actions).where(eq(actions.kind, "contact.share")));
    // Nothing is on record for it, so it is still owed.
    expect(await shares()).toEqual([]);
    await h.ambaron.housekeeping();
    expect(h.messaging.cardAttempts).toBe(0);

    await h.text(phone, "thanks", { chatId: CHAT });
    expect(h.messaging.cardsShared).toEqual([CHAT]);
    expect(h.messaging.bodies(phone)).toEqual([DONE_TEXT, "Hi Maya!", CONTACT_CARD_LINE]);
    expect(await shares()).toHaveLength(1);
  });

  it("sends nothing more when the model answered, with the tool or in plain text", async () => {
    const h = silent(database, { script: replyOnce("Which coat?") });
    const phone = newPhone();
    await h.text(phone, "find me a coat");
    expect(h.messaging.bodies(phone)).toEqual(["Which coat?"]);

    const plain = silent(database, { script: [{ toolCalls: [], text: "Sure, one moment." }] });
    const other = newPhone();
    await plain.text(other, "hello");
    expect(plain.messaging.bodies(other)).toEqual(["Sure, one moment."]);
  });

  it("sends nothing more when code wrote the text", async () => {
    const ASK = "can you pay halo nails $45 for my gel mani";
    const h = silent(database, {
      script: byBuyerText({
        [ASK]: inTurn(() => call("propose_payment", JSON.parse(paymentArgs()))),
      }),
    });
    const phone = newPhone();
    await h.text(phone, ASK);
    // The text with the approval link is code's, and it is all the buyer is sent.
    const bodies = h.messaging.bodies(phone);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatch(/^Pay \$45\.00 to Halo Nails\?\n/);
  });

  it("stays quiet when a text may have reached the buyer, and when one failed", async () => {
    for (const mode of ["unknown", "refuse"] as const) {
      const h = silent(database, { script: replyOnce("Got it.") });
      h.messaging.mode = mode;
      const phone = newPhone();
      await h.text(phone, "hello");
      // The one try was the model's reply. No second text went into a provider in trouble.
      expect(h.messaging.attempts, mode).toBe(1);
      const scope = await h.scopeFor(phone);
      const texts = await scope.run((tx) =>
        tx.select().from(actions).where(eq(actions.kind, "message.send")),
      );
      expect(
        texts.map((text) => text.payload.body),
        mode,
      ).toEqual(["Got it."]);
    }
  });

  it("does not send it twice when the event is run again", async () => {
    const h = silent(database, { script: [] });
    const phone = newPhone();
    const result = await h.text(phone, "hello?");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(events).set({ status: "received" }).where(eq(events.id, result.eventId)),
    );
    await h.ambaron.runner.processEvent(result.eventId);
    expect(h.messaging.bodies(phone)).toEqual([NOTHING_SAID_TEXT]);
  });

  it("is not sent by a run that was replaced", async () => {
    let release: () => void = () => {};
    const hang = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstRun = true;
    const h = silent(database, {
      queueMode: "manual",
      script: async (request) => {
        if (toolOutputs(request).length > 0) {
          return { toolCalls: [] };
        }
        if (firstRun) {
          firstRun = false;
          await hang;
          // The replaced run comes back with nothing to say at all.
          return { toolCalls: [] };
        }
        return { toolCalls: [call("create_task", { title: "Buy shampoo", due_at: null })] };
      },
    });
    const phone = newPhone();
    const result = await h.text(phone, "remind me to buy shampoo");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    h.ambaron.inlineQueue?.pending.splice(0);
    const stuck = h.ambaron.runner.processEvent(result.eventId);
    while (h.model.requests.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    h.clock.advanceMinutes(11);
    const second = await h.ambaron.runner.processEvent(result.eventId);
    expect(second.status).toBe("done");
    // The run that took over kept the task and said nothing, so it sent a line. One line.
    expect(h.messaging.bodies(phone)).toEqual([DONE_TEXT]);

    release();
    expect((await stuck).status).toBe("skipped");
    expect(h.messaging.bodies(phone)).toEqual([DONE_TEXT]);
    const scope = await h.scopeFor(phone);
    expect(await scope.run((tx) => tx.select().from(tasks))).toHaveLength(1);
  });

  it("is not sent for a run that a report from outside started", async () => {
    const ASK = "let me know when my order ships";
    const h = silent(database, {
      script: byBuyerText({
        [ASK]: inTurn(() => call("reply_to_customer", { text: "I will.", finished: true })),
      }),
    });
    const phone = newPhone();
    const taken = await h.text(phone, ASK);
    if (taken.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    expect(h.messaging.bodies(phone)).toEqual(["I will."]);

    // The report's run is the model's too, and here it says nothing.
    const report = await h.ambaron.router.ingest({
      type: "outside.report",
      source: "test shop",
      externalId: "shipped-1",
      customerId: taken.customerId,
      summary: "Nothing has shipped yet.",
    });
    expect(report.status).toBe("accepted");
    expect(h.messaging.bodies(phone)).toEqual(["I will."]);
  });
});

describe("reading arguments and moving between two models", () => {
  const TERRA = "gpt-6.1-terra";
  const SOL = "gpt-6.1-sol";
  const TWO_MODELS = { MODEL_TALK: TERRA, MODEL_ACT: SOL };
  /** A task with a blank due time, which the shared step reads as absent. */
  const SHAMPOO = { title: "Buy shampoo", due_at: "" };
  /** A payment whose arguments the tool's schema would refuse. */
  const PAY_BAD = { amount_cents: 0, payee: "", reason: "" };
  /** The first model's answer, and then whatever the acting model does with the step. */
  const firstThen =
    (
      first: ReturnType<typeof call>[],
      acting: (outputs: Record<string, unknown>[]) => ReturnType<typeof call>[],
    ): Script =>
    (request) => {
      const outputs = toolOutputs(request);
      if (request.model === SOL) {
        return { toolCalls: acting(outputs) };
      }
      return { toolCalls: outputs.length === 0 ? first : [] };
    };

  it("decides whether a tool acts from its declaration alone, whatever the arguments hold", async () => {
    expect(toolActs("propose_payment")).toBe(true);
    expect(toolActs("create_task")).toBe(false);
    // Arguments the tool's schema would refuse. The answer is set aside all the same:
    // nothing of the arguments is read to decide it.
    const acts = harness(database, {
      settings: TWO_MODELS,
      script: firstThen([call("propose_payment", PAY_BAD)], (outputs) =>
        outputs.length === 0
          ? [call("reply_to_customer", { text: "Which time?", finished: false })]
          : [],
      ),
    });
    await acts.text(newPhone(), "2");
    expect(acts.model.requests.map((request) => request.model)).toEqual([TERRA, SOL, SOL]);
    // Nothing that is not valid JSON is read either.
    const broken = harness(database, {
      settings: TWO_MODELS,
      script: firstThen(
        [{ id: "call_1", name: "propose_payment", arguments: "{not json" }],
        (outputs) =>
          outputs.length === 0
            ? [call("reply_to_customer", { text: "Which time?", finished: false })]
            : [],
      ),
    });
    await broken.text(newPhone(), "2");
    expect(broken.model.requests.map((request) => request.model)).toEqual([TERRA, SOL, SOL]);

    // A tool that does not act stays with the first model, and its blank argument is read
    // as absent there as anywhere.
    const stays = harness(database, {
      settings: TWO_MODELS,
      script: firstThen([call("create_task", SHAMPOO)], () => []),
    });
    const phone = newPhone();
    await stays.text(phone, "remind me to buy shampoo");
    expect(stays.model.requests.map((request) => request.model)).toEqual([TERRA, TERRA]);
    const scope = await stays.scopeFor(phone);
    expect(await scope.run((tx) => tx.select().from(tasks))).toMatchObject([
      { title: "Buy shampoo", dueAt: null },
    ]);
  });

  it("neither reads nor carries out the calls of an answer that was set aside", async () => {
    const h = harness(database, {
      settings: TWO_MODELS,
      // Set aside: a task that would be stored if it were read, beside a payment that acts
      // and that the tool's schema would answer with a refusal.
      script: firstThen(
        [call("create_task", SHAMPOO), call("propose_payment", PAY_BAD)],
        (outputs) =>
          outputs.length === 0 ? [call("reply_to_customer", { text: "Hi.", finished: false })] : [],
      ),
    });
    const phone = newPhone();
    await h.text(phone, "2");
    expect(h.model.requests.map((request) => request.model)).toEqual([TERRA, SOL, SOL]);
    expect(h.messaging.bodies(phone)).toEqual(["Hi."]);
    const scope = await h.scopeFor(phone);
    expect(await scope.run((tx) => tx.select().from(tasks))).toEqual([]);
    expect(
      await scope.run((tx) => tx.select().from(actions).where(eq(actions.kind, "payment.make"))),
    ).toEqual([]);
    // The only tool result any model was shown is the reply's. A set-aside call that had
    // been read would have left the schema's refusal, or a task, behind it.
    const shown = h.model.requests.flatMap((request) => toolOutputs(request));
    expect(JSON.stringify(shown)).not.toContain("invalid arguments");
    expect(shown.every((output) => output.status === "sent")).toBe(true);
    const [run] = await scope.run((tx) => tx.select().from(runs));
    expect(run?.outcome).toBe("reply_to_customer");
  });

  it("sends the fixed line once when a run moved to the acting model and then said nothing", async () => {
    const h = harness(database, {
      settings: TWO_MODELS,
      nothingSaidLine: true,
      // The answer that is set aside also asks for a tool that would have worked. It was
      // never called, so the run called no tool and is not told "done".
      script: firstThen(
        [call("update_card", { field: "name", value: "Maya" }), call("propose_payment", PAY_BAD)],
        () => [],
      ),
    });
    const phone = newPhone();
    await h.text(phone, "2");
    expect(h.model.requests.map((request) => request.model)).toEqual([TERRA, SOL]);
    expect(h.messaging.bodies(phone)).toEqual([NOTHING_SAID_TEXT]);
  });

  it("sends no fixed line when the first answer was set aside and the second replied", async () => {
    const h = harness(database, {
      settings: TWO_MODELS,
      nothingSaidLine: true,
      script: firstThen(
        // The set-aside answer had a reply of its own, which is not sent and does not count.
        [
          call("reply_to_customer", { text: "TERRA says paid.", finished: true }),
          call("propose_payment", PAY_BAD),
        ],
        (outputs) =>
          outputs.length === 0
            ? [call("reply_to_customer", { text: "Which time?", finished: true })]
            : [],
      ),
    });
    const phone = newPhone();
    await h.text(phone, "2");
    expect(h.messaging.bodies(phone)).toEqual(["Which time?"]);
  });

  it("declares the tools the same way whichever model is asked", async () => {
    const bodies: { model: string; tools: Record<string, unknown>[] }[] = [];
    const model = new OpenAIModel({
      apiKey: "test-key",
      fetch: (async (_url: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ status: "completed", output: [] }), { status: 200 });
      }) as typeof fetch,
    });
    for (const name of [TERRA, SOL]) {
      await model.respond({
        model: name,
        system: "",
        messages: [],
        tools: toolsFor("customer", ON),
      });
    }
    expect(bodies.map((body) => body.model)).toEqual([TERRA, SOL]);
    expect(bodies[0]?.tools).toEqual(bodies[1]?.tools);
    for (const body of bodies) {
      const sent = body.tools.find((tool) => tool.name === "create_task")?.parameters as {
        required: string[];
        properties: Record<string, { type: unknown }>;
      };
      expect(sent.required).toEqual(["title", "due_at"]);
      expect(sent.properties.due_at?.type).toEqual(["string", "null"]);
      expect(body.tools.map((tool) => tool.name)).toContain("propose_payment");
    }
    // And the runner hands both models the same tools to declare.
    const h = harness(database, {
      settings: TWO_MODELS,
      script: firstThen([call("propose_payment", PAY_BAD)], () => []),
    });
    await h.text(newPhone(), "2");
    expect(h.model.requests.map((request) => request.model)).toEqual([TERRA, SOL]);
    expect(h.model.requests[1]?.tools).toEqual(h.model.requests[0]?.tools);
  });
});

describe("what the model is told it cannot do yet", () => {
  it("says so in the rules every run is given", async () => {
    const h = harness(database, { script: replyOnce("Hi.") });
    await h.text(newPhone(), "hey");
    const rules = h.model.requests[0]?.system ?? "";
    // Saved searches watch car listings. The model contacts no dealer, pays for nothing and buys
    // nothing itself: dealer contact comes only with the Buying Pass. The search for things to
    // buy that came with the fork is gone.
    expect(rules).toContain("You can save a search for cars and watch listings for the buyer.");
    expect(rules).not.toMatch(/things to buy|find_products|show_products|products_found/);
    expect(rules).toContain(
      "You cannot contact a dealer yourself, pay for anything or buy anything: dealer contact comes only with the Buying Pass. Say so plainly when the buyer asks.",
    );
    expect(rules).not.toContain("Watching car listings");
    expect(rules).not.toContain("You cannot search for products");
    // Nothing in the rules names a tool or a kind of work that was taken out.
    expect(rules).not.toMatch(
      /book_by_phone|find_places|call_place|add_business|medical|phone a business/i,
    );
    expect(rules).toContain("tell the buyer in a line what did not work. Do not go quiet.");
    expect(rules).toContain("Give null for a tool argument you have nothing for.");
  });
});

describe("ids inside a list", () => {
  const REAL = "139a7eb8-e30f-4e3d-903f-c0445a77241f";
  const OTHER = "5b0f3c1e-8d7a-4a51-9c11-2f6f0a1d9e77";
  const refused = (key: string) => ({
    ok: false,
    error: `${key} was the all-zeros placeholder, which is never a real id. Give an id from what you know or from a tool's answer, or do not use this tool.`,
  });
  it("reads the tools that take a list, so the shared step covers them", () => {
    const names = ALL.filter((spec) =>
      Object.values(flatShape(spec.parameters)?.properties ?? {}).some(
        (property) => property.type === "array",
      ),
    ).map((spec) => spec.name);
    expect(names.sort()).toEqual([
      "answer_dealer",
      // Step 4: shops.
      "ask_to_call_shops",
      "change_search",
      "compare_cars",
      "save_search",
      "send_alert",
    ]);
  });

  it("refuses the all-zeros id among the listing ids of send_alert, before the tool runs", async () => {
    // The context has no scope: a lookup of any id would throw, and the answer would be
    // "the tool failed" instead of these words.
    const ctx = contextFor("send_alert");
    expect(ctx.trust).toBe("alert");
    for (const ids of [[ZERO], [REAL, ZERO], [ZERO, ZERO], [REAL, ` ${ZERO} `]]) {
      expect(
        await executeTool(
          ctx,
          "send_alert",
          JSON.stringify({ listing_ids: ids, message: "Worth a look." }),
        ),
        JSON.stringify(ids),
      ).toEqual(refused("listing_ids"));
    }
  });

  it("refuses the all-zeros id among the listing ids of compare_cars, before the tool runs", async () => {
    // As for send_alert, the context has no scope, so any lookup would throw.
    const ctx = contextFor("compare_cars");
    expect(ctx.trust).toBe("customer");
    for (const ids of [
      [REAL, ZERO],
      [ZERO, OTHER],
      [REAL, OTHER, ZERO],
      [REAL, ` ${ZERO} `],
    ]) {
      expect(
        await executeTool(ctx, "compare_cars", JSON.stringify({ listing_ids: ids })),
        JSON.stringify(ids),
      ).toEqual(refused("listing_ids"));
    }
  });

  // Step 4: shops.
  it("refuses the all-zeros id among the shop ids of ask_to_call_shops, before the tool runs", async () => {
    // As for send_alert, the context has no scope, so any lookup would throw.
    const ctx = contextFor("ask_to_call_shops");
    expect(ctx.trust).toBe("customer");
    for (const ids of [[ZERO], [REAL, ZERO], [REAL, OTHER, ` ${ZERO} `]]) {
      expect(
        await executeTool(
          ctx,
          "ask_to_call_shops",
          JSON.stringify({ shop_ids: ids, purpose: "quote" }),
        ),
        JSON.stringify(ids),
      ).toEqual(refused("shop_ids"));
    }
  });

  it("leaves real ids in a list as they were given, in order", () => {
    // A list of flat objects, each with a list of ids: no tool takes one today.
    const rows = {
      type: "object",
      properties: {
        rows: {
          type: "array",
          items: {
            type: "object",
            properties: { uses: { type: "array", items: { type: "string", format: "uuid" } } },
            required: ["uses"],
          },
        },
      },
      required: ["rows"],
    };
    const given = { rows: [{ uses: [REAL, OTHER] }, { uses: [OTHER] }] };
    expect(readArguments(rows, given)).toEqual({ ok: true, value: given });
    const alert = ALL.find((tool) => tool.name === "send_alert");
    const message = "Worth a look.";
    expect(readArguments(alert?.parameters ?? {}, { listing_ids: [REAL, OTHER], message })).toEqual(
      {
        ok: true,
        value: { listing_ids: [REAL, OTHER], message },
      },
    );
    // Something that is not a list is left for the tool's schema to refuse.
    expect(readArguments(alert?.parameters ?? {}, { listing_ids: ZERO, message })).toEqual({
      ok: true,
      value: { listing_ids: ZERO, message },
    });
  });

  it("reads an object in a list by the same rules as the arguments themselves", () => {
    const schema = {
      type: "object",
      properties: {
        rows: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string", format: "uuid" },
              other_id: { type: "string", format: "uuid" },
              note: { type: "string" },
            },
            required: ["id"],
          },
        },
        ids: { type: "array", items: { type: "string", format: "uuid" } },
      },
      required: ["rows"],
    };
    expect(
      readArguments(schema, { rows: [{ id: REAL, other_id: ZERO, note: " " }], ids: null }),
    ).toEqual({ ok: true, value: { rows: [{ id: REAL }] } });
    expect(readArguments(schema, { rows: [{ id: REAL }, { id: ZERO }] })).toEqual(refused("id"));
    // An optional list is absent when null, and an id in it is still never the placeholder.
    expect(readArguments(schema, { rows: [], ids: [ZERO] })).toEqual(refused("ids"));
    const declared = declareForStrictMode(schema) as {
      properties: {
        rows: {
          type: unknown;
          items: {
            required: string[];
            additionalProperties: unknown;
            properties: Record<string, { type: unknown }>;
          };
        };
        ids: { type: unknown };
      };
    };
    expect(declared.properties.rows.type).toBe("array");
    expect(declared.properties.ids.type).toEqual(["array", "null"]);
    expect(declared.properties.rows.items.required).toEqual(["id", "other_id", "note"]);
    expect(declared.properties.rows.items.additionalProperties).toBe(false);
    expect(declared.properties.rows.items.properties.id?.type).toBe("string");
    expect(declared.properties.rows.items.properties.other_id?.type).toEqual(["string", "null"]);
  });

  it("still sends a list of lists, or an object straight inside the arguments, as it is", () => {
    const lists = {
      type: "object",
      properties: { grid: { type: "array", items: { type: "array", items: { type: "string" } } } },
    };
    expect(flatShape(lists)).toBeUndefined();
    expect(declareForStrictMode(lists)).toBe(lists);
    const given = { grid: [[ZERO]] };
    expect(readArguments(lists, given)).toEqual({ ok: true, value: given });
  });
});

describe("the buyer's email on their card", () => {
  it("is refused to update_card in fixed words, in the JSON the real model sends, before anything is read", async () => {
    // Only the trust is set: the refusal comes before the tool reaches the database.
    const ctx = contextFor("update_card");
    for (const args of [
      '{"field":"email","value":"someone.else@example.com"}',
      '{"field":"Email","value":"someone.else@example.com"}',
      '{"field":"email address","value":"someone.else@example.com"}',
      '{"field":"email_verified","value":"true"}',
      '{"field":"Email Verified","value":"false"}',
      '{"field":"verified email","value":"yes"}',
      '{"field":"is_email_verified","value":"true"}',
      '{"field":"buyer e-mail","value":"someone.else@example.com"}',
    ]) {
      expect(await executeTool(ctx, "update_card", args), args).toEqual({
        ok: false,
        error:
          "the buyer's email address comes from their sign-up on the Ambaron website and cannot be set or changed in the chat. Do not store it here. If the buyer asks to change it, say that it cannot be changed yet.",
      });
    }
  });
});
