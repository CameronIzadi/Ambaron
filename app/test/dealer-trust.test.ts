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

describe("a run a dealer's email starts", () => {
  it("is offered record_quote and record_dealer_financing alone, with or without the payment stand-in", () => {
    for (const payOnBehalf of [false, true]) {
      expect(toolsFor("dealer", { payOnBehalf }).map((tool) => tool.name)).toEqual([
        "record_quote",
        "record_dealer_financing",
      ]);
    }
  });

  it("is refused every other tool there is by executeTool, before anything runs", async () => {
    expect(everyTool().length).toBeGreaterThan(10);
    const its = ["record_quote", "record_dealer_financing"];
    for (const payOnBehalf of [false, true]) {
      for (const name of everyTool().filter((tool) => !its.includes(tool))) {
        const ctx = contextAt("dealer", payOnBehalf);
        expect(await executeTool(ctx, name, "{}"), name).toEqual({
          ok: false,
          error: `the tool "${name}" is not available in this run`,
        });
        expect(ctx.toolErrors).toEqual([]);
      }
    }
  });

  it("is the only kind of run offered record_quote and record_dealer_financing", async () => {
    for (const trust of ["customer", "third_party", "system", "alert"] as const) {
      for (const payOnBehalf of [false, true]) {
        for (const name of ["record_quote", "record_dealer_financing"]) {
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
