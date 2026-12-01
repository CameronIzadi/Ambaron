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
    expect(hash(RULES)).toBe("34ca222cb943775b04acb621eab98d6030889532c46ae145cec891ea4c64fa3c");
    expect(hash(ALERT_RULES)).toBe(
      "3cb0ad9319da555602ae9f15258ff61557cfc2a629df4d862aadad1409b6ae99",
    );
  });

  it("has the rules of a dealer's run and its sentence, word for word", () => {
    // A dealer's run has rules of its own (src/agent/rules/dealer-run.ts), never the buyer's.
    expect(hash(DEALER_RUN_RULES)).toBe(
      "cc06b68edd706fa26c40c415ee6b5323ce6330c970c236f275c93efc49f5bc9d",
    );
    expect(hash(`${DEALER_RUN_RULES}\n\nThis run: ${TRUST_NOTE.dealer}`)).toBe(
      "8b61d0c19f689b9adebc93be0a8b5b39af730c0a7cddfe309bcc8cb639d7fb65",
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
      "149b9e100b18b2e227873297a35a8a3c48a2913968e4237559c92d5d80226633",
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
      "record_dealer_reply",
      "reply_to_dealer",
      "note_for_buyer",
      "finish",
    ]);
    // Unlike the other pins, which hash the registry's form, this hashes the tool as declared to the model (after the strict-mode step).
    expect(hash(JSON.stringify(offered))).toBe(
      "5db87b42f375cffc5eb0bc8a00c92f1d67a1730c5950bbd6e9c575ad7335e581",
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
      customer: "adf770f6b74abf44d35f9598880830cd25b4eae4596271f194481ae2ee491385",
      third_party: "8412caf0b9b15204af7248d2229e8382960012e2ae2dc16448907fcdc587cb22",
      system: "540954c876912294345c2f562cdb31f290988569bfb7ae8b993c9522a5e6c7c6",
      alert: "7e2a650f2d3cffa120e215aaf84c85b9009bcdaabda46505a5ef45cb7bdf0ad1",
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
    // The features' fifth buyer line is the one on a stop in words code does not read.
    expect(FEATURE_RULE_LINES.buyer).toHaveLength(5);
    expect(FEATURE_RULE_LINES.buyer[4]).toMatch(
      /^- When the buyer asks, in whatever words, to stop/,
    );
    expect(FEATURE_RULE_LINES.alert).toHaveLength(4);
    // The pass's six lines of its purchase and reach, then four of its end and refunds.
    expect(PASS_RULE_LINES.buyer).toHaveLength(10);
    expect(PASS_RULE_LINES.buyer[5]).toContain("give no date and do not say it is soon");
    const [ended, refund, bank, end] = PASS_RULE_LINES.buyer.slice(6);
    expect(ended).toMatch(/^- buyer_pass also says why a pass ended/);
    expect(refund).toMatch(/call explain_pass_refund/);
    expect(bank).toMatch(/^- Never ask for or take a bank account or routing number/);
    expect(end).toMatch(/call end_buying_pass with reason cancel/);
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
