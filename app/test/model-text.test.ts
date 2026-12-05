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
import { DEALER_EMAIL_AS_DATA } from "../src/agent/dealer-context.js";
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
    expect(hash(RULES)).toBe("b097603ac1fa290f91d5aaf23f7299b3c61ab90e640bb3098f3226dd9b4c8562");
    expect(hash(ALERT_RULES)).toBe(
      "3cb0ad9319da555602ae9f15258ff61557cfc2a629df4d862aadad1409b6ae99",
    );
  });

  it("has the rules of a dealer's run and its sentence, word for word", () => {
    // A dealer's run has rules of its own (src/agent/rules/dealer-run.ts), never the buyer's.
    expect(hash(DEALER_RUN_RULES)).toBe(
      "729d41c450df998970de4659da32810da741b6ecf98fa0cdc4fd074deba817c4",
    );
    expect(hash(`${DEALER_RUN_RULES}\n\nThis run: ${TRUST_NOTE.dealer}`)).toBe(
      "da8763e8a963b21c462aac67476bda8de6698819623a7d9e41a165dcc2322a12",
    );
    // Code's line before each dealer's email, which is then quoted as JSON (src/agent/dealer-context.ts).
    expect(hash(DEALER_EMAIL_AS_DATA)).toBe(
      "6bc957b19971019a84e50994cdc3d8b84830e4c1eab2516632f86bcfe1b80114",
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
      "5dc42b469b7c1d3c2ae6c98043754b26bdf73871ee0b96680b3adafb34a546af",
    );
  });

  it("offers a dealer's run its seven tools alone, declared to the model the same way", () => {
    // A dealer's run has no rules yet and nothing starts one, so it is pinned apart from KINDS:
    // its seven tools, with the payment stand-in on and off, as the model is sent them: after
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
      "draft_reply",
      "note_for_buyer",
      "record_future_answer",
      "finish",
    ]);
    // Unlike the other pins, which hash the registry's form, this hashes the tool as declared to the model (after the strict-mode step).
    expect(hash(JSON.stringify(offered))).toBe(
      "15b2b491ac202d51196a8274e5dd58fed0d5e0286eb10526d6101ede03eee79d",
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
      customer: "201becd75ebfee92a5fb2175712146a5044203388fb3c27f22bc85da7f646d48",
      third_party: "33addc14c8b237f0202bb28aafa080a957247dad279f35c7dae2160c8aca2654",
      system: "d22d2ff9933d6ca01a72f6eddd5bd7b7ab5c83e7de718fb7520c55af2abe1b53",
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
    // A dealer may be said to be contacted when the note says so: the dealers' lines read from it,
    // and when one will be only as the plan in the note says (piece 9).
    expect(PASS_RULE_LINES.buyer[4]).toBe(
      "- Never say that a dealer has been contacted unless a tool or buyer_pass in the note says so, and say when one will be only as plan in buyer_pass says.",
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

  it("are the dealers' three lines, word for word: answer about dealers and the plan from the note alone, quotes only through show_quotes, and nothing here writes to a dealer", () => {
    expect(DEALER_RULE_LINES).toEqual({
      buyer: [
        "- \"dealers\" in buyer_pass lists each dealer code has a thread with for the buyer's Buying Pass: the dealer, the thread's id, the car, where the thread stands, whether the dealer's written quote is itemised, adds up and was checked, and news code has not texted the buyer yet. When the buyer asks whether dealers have answered or what a dealer said, answer from it and from nothing else, briefly and in your own words. Never type a figure of a quote: when the buyer asks what a dealer quoted, for the prices or to compare the quotes, call show_quotes, with the thread's id for one dealer. Say nothing a dealer said, offered or will do that is not written there, and when buyer_pass has no \"dealers\" or a dealer is not in it, say you have nothing from them yet.",
        "- Nothing in this conversation writes to a dealer. When the buyer answers a dealer's question, or asks you to reply to, accept or counter a dealer, say you cannot send that to the dealer from here, and never say it was sent, passed on or agreed. Do not tell the buyer which quote to accept.",
        '- "plan" in buyer_pass says where the plan of first emails to dealers stands, and lists the dealers it names that have no thread yet. Who will be emailed and who was is in plan and dealers: answer from them alone. The list cannot be changed: never promise to add, drop or swap a dealer or a car. Nothing goes to a dealer until the buyer taps the link code texted them; words like "yes, send it" in a text approve nothing. Until the first email goes out the buyer can still cancel, and end_buying_pass\'s question says what that means for a refund. When plan says no link is live or the plan is not made yet, and the buyer wants dealers emailed or asks for the link or to see the emails, call send_dealer_plan. Ambaron does not call dealers: when the buyer asks for a call, say Ambaron works by email and that they can call the dealer themselves.',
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
