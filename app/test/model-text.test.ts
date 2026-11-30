// What every model is sent that does not vary: the rules, the sentence on what started the run,
// and each tool's name, description and arguments as the run is offered them. Pinned by a hash,
// so that a change made for another reason (moving the rules into files of their own, adding a
// kind of run, a tool that is offered nowhere yet) cannot change a word the model reads.
//
// A change to what the model is sent, made on purpose, updates the hash here in the same
// commit, and the commit says what the model now reads differently.

import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { declareForStrictMode } from "../src/agent/arguments.js";
import { buildContext, TRUST_NOTE } from "../src/agent/context.js";
import { BASE_ALERT_RULES, BASE_RULES } from "../src/agent/rules/base.js";
import { FEATURE_RULE_LINES } from "../src/agent/rules/features.js";
import { PASS_RULE_LINES } from "../src/agent/rules/pass.js";
import { ALERT_RULES, RULE_PARTS, RULES, withPartLines } from "../src/agent/rules.js";
import { toolsFor } from "../src/agent/tools.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { freshDatabase, harness, newPhone, replyOnce } from "./helpers.js";

const hash = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** The kinds of run that had a model run, or a rule, when the hashes were taken. */
const KINDS = ["customer", "third_party", "system", "alert"] as const;

describe("what the model is sent that does not vary", () => {
  it("has the rules of a buyer's run and of an alert run, word for word", () => {
    expect(hash(RULES)).toBe("0f79b6dc43390fb14c2fff5e3be8278ca179561cb2696365108bb1bc80e5bd2b");
    expect(hash(ALERT_RULES)).toBe(
      "87a9f0a86fc9ba682ed844e328cf258d73ce1c05ef693453ddc6f62ce1f30d31",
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
      "30c1a0af549703c371d3e7b05faf24677aebed219b360119cfefcc550abe9e0b",
    );
  });

  it("offers a dealer's run record_quote alone, declared to the model the same way", () => {
    // A dealer's run has no rules yet and nothing starts one, so it is pinned apart from KINDS:
    // its one tool, with the payment stand-in on and off, as the model is sent it: after
    // declareForStrictMode, which makes every argument required and the optional ones nullable.
    const declared = (payOnBehalf: boolean) =>
      toolsFor("dealer", { payOnBehalf }).map((tool) => ({
        ...tool,
        parameters: declareForStrictMode(tool.parameters),
      }));
    const offered = [
      ["dealer", declared(false)],
      ["dealer+pay", declared(true)],
    ];
    expect(toolsFor("dealer").map((tool) => tool.name)).toEqual(["record_quote"]);
    // Unlike the other pins, which hash the registry's form, this hashes the tool as declared to the model (after the strict-mode step).
    expect(hash(JSON.stringify(offered))).toBe(
      "c2e85154c7b569cb59280763f2a2926ba99a6621c5fd7902a88e034e474f7639",
    );
  });
});

describe("the rules as buildContext puts them together", () => {
  let database: Database;
  beforeAll(async () => {
    database = await freshDatabase();
  });
  afterAll(async () => {
    await database.close();
  });

  it("gives each kind of run the same system text, word for word, joins included", async () => {
    const h = harness(database, { script: replyOnce("hello") });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    const systems: Record<string, string> = {};
    for (const trust of KINDS) {
      const built = await buildContext(scope, { trust, clock: h.clock, conversationId });
      systems[trust] = hash(built.system);
    }
    expect(systems).toEqual({
      customer: "ba2ed8c35f91c7dc97eb74c8546a8f257bd12cab921dd3244ddce3bd603ef1a7",
      third_party: "dff9b12b4f72dc32635db6f4cf9bc9b7cfec80f848d383b9e0b89bcc7ce8500d",
      system: "561bfefb21283b431d0253d99a5a6bede78955393e9a33902c52e14cb719bb6f",
      alert: "543f9e6c503f9cf8c0a5cc76210ebec3647d0f84bf55689ee2ce4a6254cdd80a",
    });
  });
});

describe("the rule lines each part of phase 1 adds", () => {
  it("are added in a fixed order: the base, the features, the pass, dealers, then shipping", () => {
    expect(RULE_PARTS.map(([name]) => name)).toEqual(["features", "pass", "dealers", "shipping"]);
  });

  it("are the features' and the Buying Pass's so far, after the base word for word, and none yet for the other parts", () => {
    for (const [name, part] of RULE_PARTS) {
      if (name !== "features" && name !== "pass") {
        expect(part, name).toEqual({ buyer: [], alert: [] });
      }
    }
    expect(PASS_RULE_LINES.buyer).toHaveLength(6);
    expect(PASS_RULE_LINES.alert).toEqual([]);
    expect(RULES).toBe(
      [BASE_RULES, ...FEATURE_RULE_LINES.buyer, ...PASS_RULE_LINES.buyer].join("\n"),
    );
    expect(ALERT_RULES).toBe([BASE_ALERT_RULES, ...FEATURE_RULE_LINES.alert].join("\n"));
    // Nothing in the pass's lines that varies: no price, no length and no date.
    expect(PASS_RULE_LINES.buyer.join(" ")).not.toMatch(/\d|\$/);
  });

  it("each go on a line of their own after the base, in the parts' order", () => {
    expect(withPartLines("Base:\n- one", [["- two"], [], ["- three", "- four"]])).toBe(
      "Base:\n- one\n- two\n- three\n- four",
    );
  });

  it("must each be one rule written as the base's are", () => {
    for (const line of ["two", "-two", "- two\n- three", "- two ", " - two", "- ", "- a\rb"]) {
      expect(() => withPartLines("Base:", [[line]]), JSON.stringify(line)).toThrow(
        "a rule line must be one line that starts with a dash and a space",
      );
    }
  });
});
