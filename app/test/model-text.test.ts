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
import { CAR_RULE_LINES } from "../src/agent/rules/cars.js";
import { DEALER_RUN_RULES } from "../src/agent/rules/dealer-run.js";
import { DEALER_RULE_LINES } from "../src/agent/rules/dealers.js";
import { FEATURE_RULE_LINES } from "../src/agent/rules/features.js";
// Step 4: owner agent.
import { OWNER_RULE_LINES } from "../src/agent/rules/owner.js";
import { PASS_RULE_LINES } from "../src/agent/rules/pass.js";
import { SHIPPING_RULE_LINES } from "../src/agent/rules/shipping.js";
// Step 4: shops.
import { SHOP_RULE_LINES } from "../src/agent/rules/shops.js";
import { ALERT_RULES, RULE_PARTS, RULES, withPartLines } from "../src/agent/rules.js";
import { toolsFor } from "../src/agent/tools.js";
import { planName } from "../src/billing/plan-names.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { freshDatabase, harness, newPhone, replyOnce } from "./helpers.js";

const hash = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** The kinds of run that had a model run, or a rule, when the hashes were taken. */
const KINDS = ["customer", "third_party", "system", "alert"] as const;

describe("what the model is sent that does not vary", () => {
  it("has the rules of a buyer's run and of an alert run, word for word", () => {
    expect(hash(RULES)).toBe("e9206b74fceb2de77e3b66f774c7bf942ceb99cd739cad05790a61dc78238cda");
    expect(hash(ALERT_RULES)).toBe(
      "3cb0ad9319da555602ae9f15258ff61557cfc2a629df4d862aadad1409b6ae99",
    );
  });

  it("has the rules of a dealer's run and its sentence, word for word", () => {
    // A dealer's run has rules of its own (src/agent/rules/dealer-run.ts), never the buyer's.
    expect(hash(DEALER_RUN_RULES)).toBe(
      "e9a287337a3ffe739b0cd825d26af4e58514e05fe545e0071b8e1f8b8465b66c",
    );
    expect(hash(`${DEALER_RUN_RULES}\n\nThis run: ${TRUST_NOTE.dealer}`)).toBe(
      "7ddd1083e53cd5807f945861fd1bb2dc2e43f4c71757a755b92ffac75d7914a0",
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
      "e09db06d73fcc8270c353db2d06000ca51cdb6417b697849a0c700e58092b5b9",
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
      "ff4640a0a3bc383d3de5290ff9800f697e4475964541369da715277c2da9cb55",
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
      customer: "6802b6471ef4681baf483859e469b9f165884a7823439cf9f91908b85a842064",
      third_party: "ba18e5739bc1a4d80a845129b4db95c07caa176cdfd47ebf4d7adbabde0d855f",
      system: "0aaee801d3ef5468625e6f0ceaa0658e7361ada63de857e1097cdb61ba5c9926",
      alert: "7e2a650f2d3cffa120e215aaf84c85b9009bcdaabda46505a5ef45cb7bdf0ad1",
    });
  });
});

describe("the rule lines each part of phase 1 adds", () => {
  it("are added in a fixed order: the base, the features, the pass, dealers, shipping, then cars", () => {
    expect(RULE_PARTS.map(([name]) => name)).toEqual([
      "features",
      "pass",
      "dealers",
      "shipping",
      "cars",
      // Step 4: shops.
      "shops",
      // Step 4: owner agent.
      "owner",
    ]);
  });

  it("are the features', the Buying Pass's, the dealers', shipping's and the cars', after the base word for word", () => {
    expect(RULE_PARTS.map(([name]) => name)).toEqual([
      "features",
      "pass",
      "dealers",
      "shipping",
      "cars",
      // Step 4: shops.
      "shops",
      // Step 4: owner agent.
      "owner",
    ]);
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
    // Step 4: owner alerts adds the cars' second line, on set_renewal.
    expect(CAR_RULE_LINES.buyer).toHaveLength(2);
    expect(CAR_RULE_LINES.buyer[1]).toMatch(
      /^- When the buyer gives the date one of their vehicles/,
    );
    // End of step 4: owner alerts.
    expect(CAR_RULE_LINES.alert).toEqual([]);
    // Shipping's line comes after the pass's and the dealers', and the cars' line last.
    expect(RULES).toBe(
      [
        BASE_RULES,
        ...FEATURE_RULE_LINES.buyer,
        ...PASS_RULE_LINES.buyer,
        ...DEALER_RULE_LINES.buyer,
        ...SHIPPING_RULE_LINES.buyer,
        ...CAR_RULE_LINES.buyer,
        // Step 4: shops.
        ...SHOP_RULE_LINES.buyer,
        // Step 4: owner agent.
        ...OWNER_RULE_LINES.buyer,
      ].join("\n"),
    );
    expect(
      RULES.endsWith(
        // Step 4: owner agent: its lines come after the shops' one.
        `\n${CAR_RULE_LINES.buyer[0]}\n${CAR_RULE_LINES.buyer[1]}\n${SHOP_RULE_LINES.buyer[0]}\n${OWNER_RULE_LINES.buyer.join("\n")}`,
      ),
    ).toBe(true);
    expect(ALERT_RULES).toBe([BASE_ALERT_RULES, ...FEATURE_RULE_LINES.alert].join("\n"));
    // Nothing in the pass's lines, the dealers' or shipping's that varies: no price, no length, no
    // date, no figure and no distance.
    expect(PASS_RULE_LINES.buyer.join(" ")).not.toMatch(/\d|\$/);
    expect(DEALER_RULE_LINES.buyer.join(" ")).not.toMatch(/\d|\$/);
    expect(SHIPPING_RULE_LINES.buyer.join(" ")).not.toMatch(/\d|\$/);
    expect(CAR_RULE_LINES.buyer.join(" ")).not.toMatch(/\d|\$/);
    // Step 4: shops. One line, for a buyer run only, with nothing that varies.
    expect(SHOP_RULE_LINES.buyer).toHaveLength(1);
    expect(SHOP_RULE_LINES.alert).toEqual([]);
    expect(SHOP_RULE_LINES.buyer.join(" ")).not.toMatch(/\d|\$/);
    // Step 4: owner agent. Eight lines, for a buyer run only, with nothing that varies.
    expect(OWNER_RULE_LINES.buyer).toHaveLength(8);
    // The first sends a plan without the car work to the plan that has it, by its one name.
    expect(OWNER_RULE_LINES.buyer[0]).toContain(`comes with ${planName("owner_small")},`);
    expect(OWNER_RULE_LINES.alert).toEqual([]);
    expect(OWNER_RULE_LINES.buyer.join(" ")).not.toMatch(/\d|\$/);
  });

  it("are the dealers' five lines, word for word: answer about dealers and the plan from the note alone, quotes only through show_quotes, and a text or a call to a dealer only on the buyer's YES", () => {
    expect(DEALER_RULE_LINES).toEqual({
      buyer: [
        "- \"dealers\" in buyer_pass lists each dealer code has a thread with for the buyer's Buying Pass: the dealer, the thread's id, the car, where the thread stands, whether the dealer's written quote is itemised, adds up and was checked, and news code has not texted the buyer yet. When the buyer asks whether dealers have answered or what a dealer said, answer from it and from nothing else, briefly and in your own words. Never type a figure of a quote: when the buyer asks what a dealer quoted, for the prices or to compare the quotes, call show_quotes, with the thread's id for one dealer. Say nothing a dealer said, offered or will do that is not written there, and when buyer_pass has no \"dealers\" or a dealer is not in it, say you have nothing from them yet.",
        "- You never write to a dealer yourself; code writes every email and the buyer approves it. When the buyer asks a dealer for one of the requests in that dealer's can_ask, or says yes to the one code offered, call ask_dealer with it; offer only requests in can_ask, and never type a figure. When the buyer answers a dealer's question about how they will pay, a trade-in or a program, call answer_dealer with what they said in their own words. Either tool texts the buyer the email and asks them to reply YES or NO: only a YES sent by itself approves it, so when the buyer's yes is inside a longer message, tell them to reply YES by itself. waiting_for_yes in buyer_pass says which email waits; never answer it for the buyer. Never say an email was sent, agreed or passed on: code's texts say so. For anything else (a visit, a deposit), say you cannot send that to the dealer from here.",
        "- Only when the buyer says in their own words that they accept the quote of a dealer they name, call accept_quote with that dealer's thread: code texts them the email, which gives the dealer their name and phone number, and it goes only on their YES by itself. Never tell the buyer which quote to accept. accepted in buyer_pass names the dealer whose quote they accepted, and then no new dealer is contacted. Only when the buyer says in their own words that that deal fell through, call deal_fell_through: code asks them to confirm. Never say a quote was accepted or the pass reopened: code's texts say so.",
        '- "plan" in buyer_pass says where the plan of first emails to dealers stands, and lists the dealers it names that have no thread yet. Who will be emailed and who was is in plan and dealers: answer from them alone. The list cannot be changed: never promise to add, drop or swap a dealer or a car. No first email goes to a dealer until the buyer taps the link code texted them; words like "yes, send it" in a text do not approve the plan. Until the first email goes out the buyer can still cancel, and end_buying_pass\'s question says what that means for a refund. When plan says no link is live or the plan is not made yet, and the buyer wants dealers emailed or asks for the link or to see the emails, call send_dealer_plan.',
        "- When the buyer asks for a dealer of their pass to be texted, call text_dealer with that dealer's thread; when they ask for one to be called, call call_dealer with it. A call only asks whether the car is still available and asks the dealer to send its price in writing; it never agrees to a price. Either tool texts the buyer exactly what will happen and asks them to reply YES or NO, and nothing goes to the dealer until a YES sent by itself. Never say a text was sent or a call was made: code's texts say so. When the tool says texts or calls are off, or refuses, say so briefly, say you are still working with that dealer by email when its thread is still open, and that the buyer can call the dealer themselves.",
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

describe("the voice of a text", () => {
  it("is I, and no rule or tool's words teach the model to name Ambaron as the one who acts", () => {
    const line = `- In your texts you are "I": "I'll remind you", never "Ambaron will remind you". Name Ambaron only for the company, its website, or its plans.`;
    expect(BASE_RULES).toContain(line);
    // Every other line and tool, whose words the model copies.
    const taught = JSON.stringify([RULES.replace(line, ""), toolsFor("customer")]);
    expect(taught).not.toMatch(/Ambaron (will|can) remind|Ambaron reminds|have Ambaron call/);
  });
});
