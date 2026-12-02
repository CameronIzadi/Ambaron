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
import { DEALER_RULE_LINES } from "../src/agent/rules/dealers.js";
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
    expect(hash(RULES)).toBe("a9f63dda83f7c7c82d5f3e09a8cb64c04b47b9f3b6c8fa1a77b83a4a81021036");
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
      "dd93d139d0c9a0f24ac464bdb0b7142e145d53c979be52574c275cfc778f0e44",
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
      customer: "620d52f437e83fc2ec923c7060979822f759ce2fe5f5fd8d3717da007cf0deb1",
      third_party: "d15db61a00f17023b59c71993b476e9dd9ce6a73b9c6ccc69f5e7b906143756f",
      system: "5082719617536ece39807255a58b0d1b3712465ae65c95cba971cabc8851d431",
      alert: "7e2a650f2d3cffa120e215aaf84c85b9009bcdaabda46505a5ef45cb7bdf0ad1",
    });
  });
});

describe("the rule lines each part of phase 1 adds", () => {
  it("are added in a fixed order: the base, the features, the pass, dealers, then shipping", () => {
    expect(RULE_PARTS.map(([name]) => name)).toEqual(["features", "pass", "dealers", "shipping"]);
  });

  it("are the features', the Buying Pass's, the dealers' and shipping's, after the base word for word", () => {
    expect(RULE_PARTS.map(([name]) => name)).toEqual(["features", "pass", "dealers", "shipping"]);
    // The features' fifth buyer line is the one on a stop in words code does not read.
    expect(FEATURE_RULE_LINES.buyer).toHaveLength(5);
    expect(FEATURE_RULE_LINES.buyer[4]).toMatch(
      /^- When the buyer asks, in whatever words, to stop/,
    );
    expect(FEATURE_RULE_LINES.alert).toHaveLength(4);
    // The pass's six lines of its purchase and reach, then four of its end and refunds.
    expect(PASS_RULE_LINES.buyer).toHaveLength(10);
    // A dealer may be said to be contacted when the note says so: the dealers' lines read from it.
    expect(PASS_RULE_LINES.buyer[4]).toBe(
      "- Never say that a dealer has been contacted unless a tool or buyer_pass in the note says so, and never say when one will be.",
    );
    expect(PASS_RULE_LINES.buyer[5]).toContain("give no date and do not say it is soon");
    const [ended, refund, bank, end] = PASS_RULE_LINES.buyer.slice(6);
    expect(ended).toMatch(/^- buyer_pass also says why a pass ended/);
    expect(refund).toMatch(/call explain_pass_refund/);
    expect(bank).toMatch(/^- Never ask for or take a bank account or routing number/);
    expect(end).toMatch(/call end_buying_pass with reason cancel/);
    expect(PASS_RULE_LINES.alert).toEqual([]);
    expect(SHIPPING_RULE_LINES.buyer).toHaveLength(1);
    expect(SHIPPING_RULE_LINES.alert).toEqual([]);
    // Shipping's line comes last, after the pass's and the dealers'.
    expect(RULES).toBe(
      [
        BASE_RULES,
        ...FEATURE_RULE_LINES.buyer,
        ...PASS_RULE_LINES.buyer,
        ...DEALER_RULE_LINES.buyer,
        ...SHIPPING_RULE_LINES.buyer,
      ].join("\n"),
    );
    expect(RULES.endsWith(`\n${SHIPPING_RULE_LINES.buyer[0]}`)).toBe(true);
    expect(ALERT_RULES).toBe([BASE_ALERT_RULES, ...FEATURE_RULE_LINES.alert].join("\n"));
    // Nothing in the pass's lines, the dealers' or shipping's that varies: no price, no length, no
    // date, no figure and no distance.
    expect(PASS_RULE_LINES.buyer.join(" ")).not.toMatch(/\d|\$/);
    expect(DEALER_RULE_LINES.buyer.join(" ")).not.toMatch(/\d|\$/);
    expect(SHIPPING_RULE_LINES.buyer.join(" ")).not.toMatch(/\d|\$/);
  });

  it("are the dealers' two lines, word for word: answer about dealers from the note alone, and nothing here writes to a dealer", () => {
    expect(DEALER_RULE_LINES).toEqual({
      buyer: [
        "- \"dealers\" in buyer_pass lists each dealer code has a thread with for the buyer's Buying Pass: the dealer, the car, where the thread stands, the dealer's written quote as code read it, and news code has not texted the buyer yet. When the buyer asks whether dealers have answered, what a dealer said or about a quote, answer from it and from nothing else, briefly and in your own words. A quote's total there is the one figure of a car you may type: give it exactly as it is written there, as the dealer's figure, and say so when it is marked not itemised, not adding up or not checked. Say nothing a dealer said, offered or will do that is not written there, and when buyer_pass has no \"dealers\" or a dealer is not in it, say you have nothing from them yet.",
        "- Nothing in this conversation writes to a dealer. When the buyer answers a dealer's question, or asks you to reply to, accept or counter a dealer, say you cannot send that to the dealer from here, and never say it was sent, passed on or agreed. Do not tell the buyer which quote to accept.",
      ],
      alert: [],
    });
    // They follow the pass's lines and come before shipping's, in the rules every buyer's run reads.
    const at = RULES.indexOf(DEALER_RULE_LINES.buyer[0] ?? "-");
    expect(at).toBeGreaterThan(RULES.indexOf(PASS_RULE_LINES.buyer.at(-1) ?? "-"));
    expect(RULES.indexOf(SHIPPING_RULE_LINES.buyer[0] ?? "-")).toBeGreaterThan(at);
    expect(ALERT_RULES).not.toContain("buyer_pass");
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
