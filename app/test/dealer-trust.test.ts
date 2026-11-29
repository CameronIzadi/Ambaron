// The kind of run a dealer's email will start (trust "dealer"). It is added before the dealer
// channel is wired, so it must reach nothing: no tool is offered at it, executeTool refuses
// every tool there, and no context can be built for it until its rules are written.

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

describe("a run a dealer's email starts", () => {
  it("is offered no tool, with or without the payment stand-in", () => {
    expect(toolsFor("dealer")).toEqual([]);
    expect(toolsFor("dealer", { payOnBehalf: true })).toEqual([]);
  });

  it("is refused every tool there is by executeTool, before anything runs", async () => {
    expect(everyTool().length).toBeGreaterThan(10);
    for (const payOnBehalf of [false, true]) {
      for (const name of everyTool()) {
        const ctx = contextAt("dealer", payOnBehalf);
        expect(await executeTool(ctx, name, "{}"), name).toEqual({
          ok: false,
          error: `the tool "${name}" is not available in this run`,
        });
        expect(ctx.toolErrors).toEqual([]);
      }
    }
  });

  it("has no rules yet, so no context is built for it", async () => {
    await expect(
      buildContext({} as Scope, {
        trust: "dealer",
        clock: new ManualClock(),
        conversationId: "00000000-0000-4000-8000-000000000001",
      }),
    ).rejects.toThrow("a dealer's run has no rules yet");
  });
});

describe("a run started by someone else's words", () => {
  it("cannot reach a tool that acts, whether a report from outside or a dealer started it", async () => {
    const acting = everyTool().filter(toolActs);
    // Guards against the check passing because nothing acts.
    expect(acting).toEqual(["propose_payment"]);
    for (const trust of ["third_party", "dealer"] as const) {
      for (const payOnBehalf of [false, true]) {
        const offered = toolsFor(trust, { payOnBehalf }).map((tool) => tool.name);
        expect(offered.filter(toolActs), `${trust} ${payOnBehalf}`).toEqual([]);
        for (const name of acting) {
          expect(
            await executeTool(contextAt(trust, payOnBehalf), name, "{}"),
            `${trust} ${name}`,
          ).toEqual({ ok: false, error: `the tool "${name}" is not available in this run` });
        }
      }
    }
  });
});
