// The reasoning OpenAI returns with a tool call, handed back with the tools' outputs on the next
// step of the same run (src/agent/models/openai.ts), and kept nowhere but the run's memory
// (src/agent/runner.ts). Nothing in this file reaches the network: every request goes through a
// fetch the test made.

import { asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelMessage, ModelRequest, ModelResponse } from "../src/agent/model.js";
import { OpenAIModel } from "../src/agent/models/openai.js";
import { call } from "../src/agent/models/scripted.js";
import { type Ambaron, createAmbaron } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
import { setImprovementUse } from "../src/db/queries.js";
import { runSteps, runs } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { Vault } from "../src/secrets/vault.js";
import { freshDatabase, harness, newPhone } from "./helpers.js";

// Made up for these tests. It is not a key.
const DUMMY_KEY = "test-key-not-real";

let database: Database;
const realFetch = vi.fn(() => {
  throw new Error("a test reached the real fetch");
});
beforeAll(async () => {
  database = await freshDatabase();
  vi.stubGlobal("fetch", realFetch);
});
afterEach(() => {
  expect(realFetch).not.toHaveBeenCalled();
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await database.close();
});

type Json = Record<string, unknown>;
interface Sent {
  json: Json;
}

/** A fetch that answers each request with the next body a test gave, or with what `answer` says. */
function fakeFetch(answer: Json[] | ((sent: Sent, at: number) => Json)) {
  const sent: Sent[] = [];
  const fn = (async (_input: unknown, init?: RequestInit) => {
    const one = { json: JSON.parse(String(init?.body)) as Json };
    sent.push(one);
    const at = sent.length - 1;
    const body = typeof answer === "function" ? answer(one, at) : answer[at];
    if (!body) {
      throw new Error("the test gave no answer for this request");
    }
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return { fn, sent };
}

const USAGE = { input_tokens: 11, output_tokens: 7 };
const MODEL = "gpt-6.1-sol";

function completed(output: Json[]): Json {
  return { status: "completed", output, usage: USAGE };
}

/** A reasoning item as the API returns one without storage, with fields this code does not know. */
function reasoning(id: string, encrypted: unknown): Json {
  return {
    type: "reasoning",
    id,
    summary: [{ type: "summary_text", text: `thinking ${id}` }],
    ...(encrypted === undefined ? {} : { encrypted_content: encrypted }),
    something_new: { nested: [1, 2, { deeper: true }] },
  };
}

function functionCall(
  callId: string,
  name = "reply_to_customer",
  args: Json = { text: "Hi" },
): Json {
  return {
    type: "function_call",
    id: `fc_${callId}`,
    call_id: callId,
    name,
    arguments: JSON.stringify(args),
    status: "completed",
    phase: "commentary",
  };
}

function messageItem(text: string): Json {
  return {
    type: "message",
    id: "msg_1",
    role: "assistant",
    status: "completed",
    phase: "commentary",
    content: [{ type: "output_text", text, annotations: [] }],
  };
}

const first: ModelRequest = {
  model: MODEL,
  system: "You are Ambaron.",
  messages: [{ role: "user", content: "hello" }],
  tools: [
    { name: "reply_to_customer", description: "Text the buyer.", parameters: { type: "object" } },
  ],
};

/** The run's next request after `response`, as the runner builds it: the answer, then each call's output. */
function nextRequest(response: ModelResponse, model = MODEL): ModelRequest {
  const messages: ModelMessage[] = [
    ...first.messages,
    {
      role: "assistant_tool_calls",
      calls: response.toolCalls,
      ...(response.carry ? { carry: response.carry } : {}),
    },
    ...response.toolCalls.map(
      (call): ModelMessage => ({
        role: "tool",
        callId: call.id,
        content: `{"ok":true,"for":"${call.id}"}`,
      }),
    ),
  ];
  return { ...first, model, messages };
}

function outputFor(callId: string): Json {
  return { type: "function_call_output", call_id: callId, output: `{"ok":true,"for":"${callId}"}` };
}

/** What the second request's input was before reasoning was handed back: the calls rebuilt. */
function rebuilt(...callIds: string[]): Json[] {
  return [
    { role: "user", content: "hello" },
    ...callIds.map((callId) => ({
      type: "function_call",
      call_id: callId,
      name: "reply_to_customer",
      arguments: JSON.stringify({ text: "Hi" }),
    })),
    ...callIds.map(outputFor),
  ];
}

async function twoSteps(output: Json[], secondModel = MODEL) {
  const { fn, sent } = fakeFetch([completed(output), completed([messageItem("Done.")])]);
  const model = new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn });
  const response = await model.respond(first);
  await model.respond(nextRequest(response, secondModel));
  return { response, sent };
}

describe("the OpenAI client hands an answer's reasoning back with its tool outputs", () => {
  it("reads [reasoning, function_call] as before, and sends both back exactly, then the output", async () => {
    const thought = reasoning("rs_1", "enc-one");
    const asked = functionCall("call_1");
    const { response, sent } = await twoSteps([thought, asked]);

    expect(response.text).toBeUndefined();
    expect(response.toolCalls).toEqual([
      { id: "call_1", name: "reply_to_customer", arguments: '{"text":"Hi"}' },
    ]);
    expect(response.usage).toEqual({
      inputTokens: 11,
      outputTokens: 7,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(response.carry?.reasoningItems).toBe(1);
    expect(sent[1]?.json.input).toEqual([
      { role: "user", content: "hello" },
      thought,
      asked,
      outputFor("call_1"),
    ]);
  });

  it("sends back two tool calls of one answer with their reasoning, in order", async () => {
    const thought = reasoning("rs_1", "enc-one");
    const one = functionCall("call_1");
    const two = functionCall("call_2");
    const { response, sent } = await twoSteps([thought, one, two]);
    expect(response.toolCalls.map((call) => call.id)).toEqual(["call_1", "call_2"]);
    expect(sent[1]?.json.input).toEqual([
      { role: "user", content: "hello" },
      thought,
      one,
      two,
      outputFor("call_1"),
      outputFor("call_2"),
    ]);
  });

  it("sends back a message item that stood beside the tool calls, and reasoning after it", async () => {
    const said = messageItem("Let me look.");
    const thoughtOne = reasoning("rs_1", "enc-one");
    const thoughtTwo = reasoning("rs_2", "enc-two");
    const asked = functionCall("call_1");
    const { response, sent } = await twoSteps([thoughtOne, said, thoughtTwo, asked]);
    expect(response.text).toBe("Let me look.");
    expect(response.carry?.reasoningItems).toBe(2);
    expect(sent[1]?.json.input).toEqual([
      { role: "user", content: "hello" },
      thoughtOne,
      said,
      thoughtTwo,
      asked,
      outputFor("call_1"),
    ]);
  });

  it("carries nothing, and sends what it sent before, when a reasoning item has no encrypted content", async () => {
    for (const missing of [undefined, null, "", 42]) {
      const { response, sent } = await twoSteps([
        reasoning("rs_1", "enc-one"),
        reasoning("rs_2", missing),
        functionCall("call_1"),
      ]);
      expect(response.carry).toBeUndefined();
      expect("carry" in response).toBe(false);
      expect(response.toolCalls.map((call) => call.id)).toEqual(["call_1"]);
      expect(sent[1]?.json.input).toEqual(rebuilt("call_1"));
    }
  });

  it("sends what it sent before when the carry is another model's or another provider's", async () => {
    const { response, sent } = await twoSteps(
      [reasoning("rs_1", "enc-one"), functionCall("call_1")],
      "gpt-6.2-sol",
    );
    expect(response.carry?.model).toBe(MODEL);
    expect(sent[1]?.json.input).toEqual(rebuilt("call_1"));

    // A carry another adapter made for the same model name is not this adapter's to send.
    const { fn, sent: again } = fakeFetch([completed([messageItem("Done.")])]);
    const carry = { ...response.carry, provider: "another" } as ModelResponse["carry"];
    await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(
      nextRequest({ ...response, carry }),
    );
    expect(again[0]?.json.input).toEqual(rebuilt("call_1"));
  });

  it("carries nothing, and sends what it sent before, for an answer with an item it has not checked", async () => {
    const thought = reasoning("rs_1", "enc-one");
    const answers: [string, Json[]][] = [
      [
        "an item of an unknown type",
        [thought, { type: "web_search_call", id: "ws_1" }, functionCall("call_1")],
      ],
      ["a message with no role or content", [{ type: "message" }, functionCall("call_1")]],
      [
        "a message that is not the assistant's",
        [{ ...messageItem("Hi."), role: undefined }, functionCall("call_1")],
      ],
      [
        "a reasoning item whose summary is not a list",
        [{ ...thought, summary: 42 }, functionCall("call_1")],
      ],
      ["a reasoning item with no id", [{ ...thought, id: undefined }, functionCall("call_1")]],
      [
        "a reasoning item whose id is not shaped like one",
        [{ ...thought, id: "rs 1" }, functionCall("call_1")],
      ],
      ["two items under one id", [thought, { ...functionCall("call_1"), id: "rs_1" }]],
      ["an item whose id is not a string", [thought, { ...functionCall("call_1"), id: 7 }]],
    ];
    for (const [what, output] of answers) {
      const { response, sent } = await twoSteps(output);
      expect(
        response.toolCalls.map((call) => call.id),
        what,
      ).toEqual(["call_1"]);
      expect("carry" in response, what).toBe(false);
      expect(sent[1]?.json.input, what).toEqual(rebuilt("call_1"));
    }
  });

  it("sends the rebuilt calls when a carry's calls are not exactly the message's own", async () => {
    const { fn } = fakeFetch([
      completed([reasoning("rs_1", "enc-one"), functionCall("call_1"), functionCall("call_2")]),
    ]);
    const response = await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(first);
    expect(response.carry?.items).toHaveLength(3);
    const calls = response.toolCalls;
    const cases: [string, ModelResponse][] = [
      [
        "a carry for another call",
        { ...response, toolCalls: [{ ...calls[0], id: "call_9" } as (typeof calls)[0]] },
      ],
      ["the calls in another order", { ...response, toolCalls: [...calls].reverse() }],
      ["one call of the two", { ...response, toolCalls: calls.slice(0, 1) }],
    ];
    for (const [what, changed] of cases) {
      const { fn: again, sent } = fakeFetch([completed([messageItem("Done.")])]);
      await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: again }).respond(nextRequest(changed));
      const input = sent[0]?.json.input as Json[];
      expect(JSON.stringify(input), what).not.toContain("enc-one");
      expect(
        input.filter((item) => item.type === "function_call"),
        what,
      ).toEqual(
        changed.toolCalls.map((call) => ({
          type: "function_call",
          call_id: call.id,
          name: call.name,
          arguments: call.arguments,
        })),
      );
    }
  });

  it("tags each answer with the model its own request named, with two requests in flight at once", async () => {
    // Both requests are sent before either is answered, and the second is answered first.
    const waiting: ((body: Json) => void)[] = [];
    const asked: string[] = [];
    const fn = (async (_input: unknown, init?: RequestInit) => {
      const json = JSON.parse(String(init?.body)) as Json;
      asked.push(String(json.model));
      const body = await new Promise<Json>((resolve) => waiting.push(resolve));
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    const model = new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn });
    const one = model.respond({ ...first, model: "gpt-6.1-terra" });
    const two = model.respond({ ...first, model: "gpt-6.2-sol" });
    await vi.waitFor(() => expect(waiting).toHaveLength(2));
    expect(asked).toEqual(["gpt-6.1-terra", "gpt-6.2-sol"]);
    waiting[1]?.(completed([reasoning("rs_2", "enc-two"), functionCall("call_2")]));
    waiting[0]?.(completed([reasoning("rs_1", "enc-one"), functionCall("call_1")]));
    const [terra, sol] = await Promise.all([one, two]);
    expect(terra.carry?.model).toBe("gpt-6.1-terra");
    expect(JSON.stringify(terra.carry?.items)).toContain("enc-one");
    expect(sol.carry?.model).toBe("gpt-6.2-sol");
    expect(JSON.stringify(sol.carry?.items)).toContain("enc-two");
  });

  it("carries nothing from an answer with no tool call, which has no outputs to go with", async () => {
    const { fn } = fakeFetch([completed([reasoning("rs_1", "enc-one"), messageItem("Hello.")])]);
    const response = await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(first);
    expect(response.text).toBe("Hello.");
    expect("carry" in response).toBe(false);
  });

  it("asks for the encrypted reasoning in every request, and stores nothing upstream", async () => {
    const { sent } = await twoSteps([reasoning("rs_1", "enc-one"), functionCall("call_1")]);
    const { sent: plain } = await twoSteps([functionCall("call_9")]);
    for (const one of [...sent, ...plain]) {
      expect(one.json.include).toEqual(["reasoning.encrypted_content"]);
      expect(one.json.store).toBe(false);
      expect(Object.keys(one.json).sort()).toEqual([
        "include",
        "input",
        "instructions",
        "model",
        "store",
        "tools",
      ]);
    }
    // An answer with no reasoning goes back whole too, as the conversation-state guide says.
    expect(plain[1]?.json.input).toEqual([
      { role: "user", content: "hello" },
      functionCall("call_9"),
      outputFor("call_9"),
    ]);
  });

  it("still refuses a whole answer with one malformed item, and carries nothing from it", async () => {
    const thought = reasoning("rs_1", "enc-MALFORMED-MARK");
    const bad: Json[][] = [
      [thought, { ...functionCall("call_1"), call_id: undefined }],
      [thought, functionCall("call_1"), "not an item" as unknown as Json],
      [thought, functionCall("call_1"), { ...functionCall("call_1") }],
      [thought, { ...functionCall("call_1"), status: "in_progress" }],
      [{ ...thought, type: undefined }, functionCall("call_1")],
    ];
    for (const output of bad) {
      const { fn } = fakeFetch([completed(output)]);
      let returned: unknown = "nothing returned";
      let error: unknown;
      try {
        returned = await new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn }).respond(first);
      } catch (thrown) {
        error = thrown;
      }
      expect(returned).toBe("nothing returned");
      expect((error as Error).message).toBe(
        "the model's response had an output item that was unfinished or malformed",
      );
      expect((error as Error).message).not.toContain("MARK");
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Through the runner, on the real client.
// ---------------------------------------------------------------------------------------------

const TERRA = "gpt-6.1-terra";
const SOL = "gpt-6.2-sol";
/** Marks put in encrypted content, to look for afterwards in every request and every table. */
const KEPT = "enc-KEPT-MARK-7f3a";
const SET_ASIDE = "enc-SETASIDE-MARK-91bc";
const ACTOR = "enc-ACTOR-MARK-c2d8";
/** Marks put in a reasoning item's summary and its content, which the API may also return. */
const SUMMARY = "SUMMARY-MARK-4e1b";
const CONTENT = "CONTENT-MARK-a09d";
const EVERY_MARK = [KEPT, SET_ASIDE, ACTOR, SUMMARY, CONTENT];

/** A reasoning item with a mark in each of its fields that hold words. */
function planted(id: string, encrypted: string): Json {
  return {
    ...reasoning(id, encrypted),
    summary: [{ type: "summary_text", text: `${SUMMARY} ${id}` }],
    content: [{ type: "reasoning_text", text: `${CONTENT} ${id}` }],
  };
}

/** Every line the app writes to the console while `work` runs, as one string. */
async function linesLogged(work: () => Promise<void>): Promise<string> {
  const said: unknown[][] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      said.push(args);
    }),
  );
  try {
    await work();
  } finally {
    for (const spy of spies) {
      spy.mockRestore();
    }
  }
  return JSON.stringify(said);
}

function appOn(fetchFn: typeof fetch): Ambaron {
  const config = loadConfig({
    AMBARON_ENV: "test",
    PUBLIC_BASE_URL: "https://ambaron.test",
    SIGNUP_REQUIRED: "off",
    OPENAI_API_KEY: DUMMY_KEY,
    MODEL_TALK: TERRA,
    MODEL_ACT: SOL,
    // The payment tool is the one that acts, and the move to the acting model rests on it.
    PAY_ON_BEHALF: "stand-in",
  } as NodeJS.ProcessEnv);
  return createAmbaron(config, {
    database,
    clock: new ManualClock(),
    vault: Vault.ephemeral(),
    fetch: fetchFn,
    // Every buyer here may text Ambaron (src/account/members-gate.ts).
    mayTextFor: async () => true,
  });
}

let textCounter = 0;
async function text(ambaron: Ambaron, from: string, body: string): Promise<string> {
  textCounter += 1;
  const taken = await ambaron.router.ingestExternal({
    type: "message.received",
    source: "reasoning-test",
    externalId: `reasoning-text-${textCounter}`,
    channel: "imessage",
    from,
    body,
  });
  if (taken.status !== "accepted") {
    throw new Error("the buyer's text was not taken in");
  }
  return taken.customerId;
}

function outputsIn(sent: Sent): Json[] {
  return (sent.json.input as Json[]).filter((item) => item.type === "function_call_output");
}

/**
 * The buyer's run: Terra saves to the card, with reasoning; then asks to pay, with reasoning,
 * which is set aside for Sol; Sol asks to pay, with reasoning; then Sol says it is done.
 */
function payingWithReasoning(sent: Sent): Json {
  const model = sent.json.model;
  const answered = outputsIn(sent).length;
  if (model === TERRA && answered === 0) {
    return completed([
      planted("rs_terra_1", KEPT),
      functionCall("call_card", "update_card", { field: "nail salon", value: "Halo Nails" }),
    ]);
  }
  if (model === TERRA) {
    return completed([
      planted("rs_terra_2", SET_ASIDE),
      functionCall("call_pay_terra", "propose_payment", {
        amount_cents: 4500,
        payee: "Halo Nails",
        reason: "a gel manicure",
      }),
    ]);
  }
  if (answered === 1) {
    return completed([
      planted("rs_sol_1", ACTOR),
      functionCall("call_pay_sol", "propose_payment", {
        amount_cents: 4500,
        payee: "Halo Nails",
        reason: "a gel manicure",
      }),
    ]);
  }
  return completed([messageItem("I sent you a link to approve it.")]);
}

/** Every row of every table, as text, for "is nowhere in it" checks. */
async function everythingStored(): Promise<string> {
  return systemRun(database.db, async (tx) => {
    const listed = await tx.execute(sql`
      select table_name as name from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE'
    `);
    const tables = (Array.isArray(listed) ? listed : (listed as { rows: unknown[] }).rows) as {
      name: string;
    }[];
    expect(tables.map((table) => table.name)).toContain("run_steps");
    const parts: string[] = [];
    for (const table of tables) {
      const rows = await tx.execute(
        sql`select coalesce(json_agg(t), '[]')::text as everything from ${sql.identifier(table.name)} t`,
      );
      const list = (Array.isArray(rows) ? rows : (rows as { rows: unknown[] }).rows) as {
        everything: string;
      }[];
      parts.push(String(list[0]?.everything));
    }
    return parts.join("\n");
  });
}

describe("the runner keeps an answer's reasoning in the run's memory only", () => {
  it("hands it back to the model that gave it, drops a set-aside answer's, and stores none", async () => {
    const { fn, sent } = fakeFetch(payingWithReasoning);
    const ambaron = appOn(fn);
    let customerId = "";
    const logged = await linesLogged(async () => {
      customerId = await text(ambaron, newPhone(), "Can you pay Halo Nails $45 for my gel mani?");
      await ambaron.housekeeping();
    });
    // Nothing of a reasoning item was written to the console.
    for (const mark of EVERY_MARK) {
      expect(logged).not.toContain(mark);
    }

    expect(sent.map((one) => one.json.model)).toEqual([TERRA, TERRA, SOL, SOL]);
    const inputs = sent.map((one) => JSON.stringify(one.json.input));
    // Terra's second step is sent its own first answer's reasoning back.
    expect(inputs[1]).toContain(KEPT);
    // The step asked again of Sol is sent what it was sent before: Terra's calls rebuilt, none of
    // Terra's reasoning, and nothing of the answer that was set aside.
    for (const input of inputs) {
      expect(input).not.toContain(SET_ASIDE);
    }
    expect(inputs[2]).not.toContain(KEPT);
    expect(inputs[2]).toContain('"call_id":"call_card"');
    // Sol's next step is sent Sol's own answer back, exactly.
    expect(inputs[3]).toContain(ACTOR);
    const back = ((sent[3]?.json.input ?? []) as Json[]).filter(
      (item) => item.type === "reasoning" || item.type === "function_call",
    );
    expect(back).toEqual([
      // Terra's answer, rebuilt for Sol as before.
      {
        type: "function_call",
        call_id: "call_card",
        name: "update_card",
        arguments: JSON.stringify({ field: "nail salon", value: "Halo Nails" }),
      },
      planted("rs_sol_1", ACTOR),
      functionCall("call_pay_sol", "propose_payment", {
        amount_cents: 4500,
        payee: "Halo Nails",
        reason: "a gel manicure",
      }),
    ]);

    // None of it is in any table: not a step, a message, a run, an event or an action.
    const stored = await everythingStored();
    for (const mark of [...EVERY_MARK, "rs_terra_1", "rs_sol_1", "thinking rs_"]) {
      expect(stored).not.toContain(mark);
    }

    // The trace says how many reasoning items came back with each answer and were held for the
    // run's next step, only when there were any, and nothing more.
    const steps = await systemRun(database.db, (tx) =>
      tx
        .select({ kind: runSteps.kind, content: runSteps.content })
        .from(runSteps)
        .where(eq(runSteps.customerId, customerId))
        .orderBy(asc(runSteps.createdAt), asc(runSteps.step)),
    );
    const answers = steps.filter(
      (step) => step.kind === "model" || step.kind === "model_set_aside",
    );
    expect(
      answers.map((step) => [step.kind, step.content.model, step.content.reasoningHeld]),
    ).toEqual([
      ["model", TERRA, "1"],
      ["model_set_aside", TERRA, undefined],
      ["model", SOL, "1"],
      ["model", SOL, undefined],
    ]);
  });

  it("writes no step while the buyer has the use of their conversations off, and still hands it back", async () => {
    const { fn, sent } = fakeFetch(payingWithReasoning);
    const ambaron = appOn(fn);
    const phone = newPhone();
    const customerId = await text(ambaron, phone, "hi");
    await systemRun(database.db, (tx) => setImprovementUse(tx, customerId, false, new Date()));
    const count = async (table: typeof runs | typeof runSteps) =>
      (
        await systemRun(database.db, (tx) =>
          tx.select({ id: table.id }).from(table).where(eq(table.customerId, customerId)),
        )
      ).length;
    const runsBefore = await count(runs);
    const stepsBefore = await count(runSteps);
    expect(stepsBefore).toBeGreaterThan(0);
    const before = sent.length;
    await text(ambaron, phone, "Can you pay Halo Nails $45 for my gel mani?");

    const later = sent.slice(before);
    expect(later.map((one) => one.json.model)).toEqual([TERRA, TERRA, SOL, SOL]);
    expect(JSON.stringify(later[3]?.json.input)).toContain(ACTOR);
    // The run happened and is on record, and not one step of it was written.
    expect(await count(runs)).toBe(runsBefore + 1);
    expect(await count(runSteps)).toBe(stepsBefore);
    const stored = await everythingStored();
    for (const mark of EVERY_MARK) {
      expect(stored).not.toContain(mark);
    }
  });

  it("marks no step when an answer carries no reasoning to hold", async () => {
    const h = harness(database, {
      script: (request) =>
        request.messages.some((message) => message.role === "tool")
          ? { toolCalls: [] }
          : {
              toolCalls: [call("update_card", { field: "shoe size", value: "8" }, "call_size")],
              carry: { provider: "test", model: request.model, items: [], reasoningItems: 0 },
            },
    });
    const phone = newPhone();
    await h.text(phone, "my shoe size is 8");
    const scope = await h.scopeFor(phone);
    const steps = await scope.run((tx) =>
      tx.select({ kind: runSteps.kind, content: runSteps.content }).from(runSteps),
    );
    const answers = steps.filter((step) => step.kind === "model");
    expect(answers.length).toBeGreaterThan(0);
    for (const step of answers) {
      expect("reasoningHeld" in step.content).toBe(false);
    }
  });
});
