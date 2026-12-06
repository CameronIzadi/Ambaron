// The kind of run a dealer's email will start (trust "dealer"). Nothing starts one yet, and it
// must reach almost nothing: it is offered record_quote alone (docs/dealers.md, "The written
// quote"), which tells nobody anything and contacts nobody; executeTool refuses it every other
// tool; and no context can be built for it until its rules are written.

import { describe, expect, it } from "vitest";
import { buildContext } from "../src/agent/context.js";
import {
  executeTool,
  type ToolContext,
  toolActs,
  toolMarks,
  toolsFor,
} from "../src/agent/tools.js";
import { ManualClock } from "../src/core/clock.js";
import type { Trust } from "../src/db/schema.js";
import type { Scope } from "../src/db/scope.js";

/** Just enough of a run's context for executeTool's first check, which comes before any work. */
const contextAt = (trust: Trust, payOnBehalf: boolean): ToolContext =>
  ({
    trust,
    payOnBehalf,
    toolErrors: [],
    clock: new ManualClock(),
    scope: {
      customerId: "none",
      run: async () => {
        throw new Error("a tool reached the database");
      },
    },
  }) as unknown as ToolContext;

const everyTool = () => toolMarks().map((tool) => tool.name);
/** The tools a dealer's run is offered, and no other run. */
const DEALER_RUN_TOOLS = [
  "record_quote",
  "reply_to_dealer",
  "draft_reply",
  "record_dealer_reply",
  "note_for_buyer",
  "record_future_answer",
  "finish",
];

describe("a run a dealer's email starts", () => {
  it("is offered its own seven tools alone, with or without the payment stand-in", () => {
    for (const payOnBehalf of [false, true]) {
      expect(toolsFor("dealer", { payOnBehalf }).map((tool) => tool.name)).toEqual([
        "record_quote",
        "record_dealer_reply",
        "reply_to_dealer",
        "draft_reply",
        "note_for_buyer",
        "record_future_answer",
        "finish",
      ]);
    }
  });

  it("is refused every other tool there is by executeTool, before anything runs", async () => {
    expect(everyTool().length).toBeGreaterThan(10);
    for (const payOnBehalf of [false, true]) {
      for (const name of everyTool().filter((tool) => !DEALER_RUN_TOOLS.includes(tool))) {
        const ctx = contextAt("dealer", payOnBehalf);
        expect(await executeTool(ctx, name, "{}"), name).toEqual({
          ok: false,
          error: `the tool "${name}" is not available in this run`,
        });
        expect(ctx.toolErrors).toEqual([]);
      }
    }
  });

  it("is the only kind of run offered any of its tools", async () => {
    for (const trust of ["customer", "third_party", "system", "alert"] as const) {
      for (const payOnBehalf of [false, true]) {
        for (const name of DEALER_RUN_TOOLS) {
          expect(
            toolsFor(trust, { payOnBehalf }).map((tool) => tool.name),
            `${trust} ${payOnBehalf}`,
          ).not.toContain(name);
          expect(
            await executeTool(contextAt(trust, payOnBehalf), name, "{}"),
            `${trust} ${name}`,
          ).toEqual({ ok: false, error: `the tool "${name}" is not available in this run` });
        }
      }
    }
  });
  it("is never given the buyer's rules or context: without its thread no context is built", async () => {
    await expect(
      buildContext({} as Scope, {
        trust: "dealer",
        clock: new ManualClock(),
        conversationId: "00000000-0000-4000-8000-000000000001",
      }),
    ).rejects.toThrow("a dealer's run needs its thread and its email");
  });
});

describe("a run started by someone else's words", () => {
  it("cannot reach a tool that acts, but a dealer's run its one reply into its own thread", async () => {
    const acting = everyTool().filter(toolActs);
    // Guards against the check passing because nothing acts.
    expect(acting).toEqual(["propose_payment", "reply_to_dealer"]);
    for (const trust of ["third_party", "dealer"] as const) {
      for (const payOnBehalf of [false, true]) {
        const offered = toolsFor(trust, { payOnBehalf }).map((tool) => tool.name);
        const own = trust === "dealer" ? ["reply_to_dealer"] : [];
        expect(offered.filter(toolActs), `${trust} ${payOnBehalf}`).toEqual(own);
        for (const name of acting.filter((tool) => !own.includes(tool))) {
          expect(
            await executeTool(contextAt(trust, payOnBehalf), name, "{}"),
            `${trust} ${name}`,
          ).toEqual({ ok: false, error: `the tool "${name}" is not available in this run` });
        }
      }
    }
  });
});
