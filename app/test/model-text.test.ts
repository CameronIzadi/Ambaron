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
import { DEALER_RUN_RULES } from "../src/agent/rules/dealer-run.js";
import { FEATURE_RULE_LINES } from "../src/agent/rules/features.js";
import { PASS_RULE_LINES } from "../src/agent/rules/pass.js";
import { SHIPPING_RULE_LINES } from "../src/agent/rules/shipping.js";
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
    expect(hash(RULES)).toBe("8e54d3caaf1c3cf21a29c0509a97a2e5c5943dfa58353e9f2148dae7d60a0e8f");
    expect(hash(ALERT_RULES)).toBe(
      "87a9f0a86fc9ba682ed844e328cf258d73ce1c05ef693453ddc6f62ce1f30d31",
    );
  });

  it("has the rules of a dealer's run and its sentence, word for word", () => {
    // A dealer's run has rules of its own (src/agent/rules/dealer-run.ts), never the buyer's.
    expect(hash(DEALER_RUN_RULES)).toBe(
      "64686cda3b0bf10558140d82b76bd02800ff4cf58c3108140c27fffe5e2e61fa",
    );
    expect(hash(`${DEALER_RUN_RULES}\n\nThis run: ${TRUST_NOTE.dealer}`)).toBe(
      "4ece6a153daf57c6cf7858ca4cb292807b683bfcd6e34cd37043356e7320edee",
    );
    // Nothing in it that varies: no figure, no name of a dealer or a car.
    expect(DEALER_RUN_RULES).not.toMatch(/\d|\$/);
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
      "3ecbc66aad7df348e972127170128fb2c0b3ac922368b5501e9c6ed3278b2dc5",
    );
  });

  it("offers a dealer's run its five tools alone, declared to the model the same way", () => {
    // A dealer's run has no rules yet and nothing starts one, so it is pinned apart from KINDS:
    // its five tools, with the payment stand-in on and off, as the model is sent them: after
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
    expect(toolsFor("dealer").map((tool) => tool.name)).toEqual([
      "record_quote",
      "reply_to_dealer",
      "record_dealer_reply",
      "note_for_buyer",
      "finish",
    ]);
    // Unlike the other pins, which hash the registry's form, this hashes the tool as declared to the model (after the strict-mode step).
    expect(hash(JSON.stringify(offered))).toBe(
      "6bd83f32b26570caaadbf9037f3b182b9b7f583e0fe467cced93fb3751409b0c",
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
      customer: "3ae83c31bd8cf4b8f6a8fac2f72309d54bb80e1e56894880f41bb017e5a22e48",
      third_party: "d203cd369bdcce68fc6f75d5deaff94da44677c336c7897e3c650a8b160700d3",
      system: "eb3299af6d8c0c8018481d7041651a8958a8cd39bf84a3d9b8c2c9a2ae30cea3",
      alert: "543f9e6c503f9cf8c0a5cc76210ebec3647d0f84bf55689ee2ce4a6254cdd80a",
    });
  });
});

describe("the rule lines each part of phase 1 adds", () => {
  it("are added in a fixed order: the base, the features, the pass, dealers, then shipping", () => {
    expect(RULE_PARTS.map(([name]) => name)).toEqual(["features", "pass", "dealers", "shipping"]);
  });

  it("are the features', the Buying Pass's and shipping's so far, after the base word for word, and none yet for the dealers", () => {
    for (const [name, part] of RULE_PARTS) {
      if (name !== "features" && name !== "pass" && name !== "shipping") {
        expect(part, name).toEqual({ buyer: [], alert: [] });
      }
    }
    expect(PASS_RULE_LINES.buyer).toHaveLength(4);
    expect(PASS_RULE_LINES.alert).toEqual([]);
    expect(SHIPPING_RULE_LINES.buyer).toHaveLength(1);
    expect(SHIPPING_RULE_LINES.alert).toEqual([]);
    // Shipping's line comes last, after the pass's and the dealers' (which has none yet).
    expect(RULES).toBe(
      [
        BASE_RULES,
        ...FEATURE_RULE_LINES.buyer,
        ...PASS_RULE_LINES.buyer,
        ...SHIPPING_RULE_LINES.buyer,
      ].join("\n"),
    );
    expect(RULES.endsWith(`\n${SHIPPING_RULE_LINES.buyer[0]}`)).toBe(true);
    expect(ALERT_RULES).toBe([BASE_ALERT_RULES, ...FEATURE_RULE_LINES.alert].join("\n"));
    // Nothing in the pass's lines or shipping's that varies: no price, no length, no date, no
    // figure and no distance.
    expect(PASS_RULE_LINES.buyer.join(" ")).not.toMatch(/\d|\$/);
    expect(SHIPPING_RULE_LINES.buyer.join(" ")).not.toMatch(/\d|\$/);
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
