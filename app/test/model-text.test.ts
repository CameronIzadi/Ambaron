// What every model is sent that does not vary: the rules, the sentence on what started the run,
// and each tool's name, description and arguments as the run is offered them. Pinned by a hash,
// so that a change made for another reason (moving the rules into files of their own, adding a
// kind of run, a tool that is offered nowhere yet) cannot change a word the model reads.
//
// A change to what the model is sent, made on purpose, updates the hash here in the same
// commit, and the commit says what the model now reads differently.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ALERT_RULES, RULES, TRUST_NOTE } from "../src/agent/context.js";
import { toolsFor } from "../src/agent/tools.js";

const hash = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** The kinds of run that had a model run, or a rule, when the hashes were taken. */
const KINDS = ["customer", "third_party", "system", "alert"] as const;

describe("what the model is sent that does not vary", () => {
  it("has the rules of a buyer's run and of an alert run, word for word", () => {
    expect(hash(RULES)).toBe("1f4a8508e1210b7929a1f659821c3ceb905372fe4a0f85a1f42102abefe4b346");
    expect(hash(ALERT_RULES)).toBe(
      "bc342cad83ba0ba9d081bbf24d202c023860545d056ee93f733885f700abc2e3",
    );
  });

  it("has the sentence on what started each kind of run, word for word", () => {
    const notes = KINDS.map((kind) => [kind, TRUST_NOTE[kind]]);
    expect(hash(JSON.stringify(notes))).toBe(
      "1ff39d298c61e1dd8d5907ac8f2d5e5ec55c3089e1088cb78eda8e067fc57784",
    );
  });

  it("offers each kind of run the same tools, described the same way", () => {
    const offered = KINDS.flatMap((kind) => [
      [kind, toolsFor(kind)],
      [`${kind}+pay`, toolsFor(kind, { payOnBehalf: true })],
    ]);
    expect(hash(JSON.stringify(offered))).toBe(
      "bedf0408fb00ae5032ab05def09afbfce2fb1efa1787500d06e242903e738351",
    );
  });
});
