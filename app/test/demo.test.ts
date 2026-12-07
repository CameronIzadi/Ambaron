// The demo's journey (scripts/demo-journey.ts), run in-process as `npm run demo` runs it, with
// each part's texts checked, so the demo cannot drift from the code it shows.

import { beforeAll, describe, expect, it } from "vitest";
import { type DemoPart, type DemoRun, runDemo } from "../scripts/demo-journey.js";
import { WELCOME_TEXT } from "../src/account/welcome.js";
import { CONTACT_CARD_LINE } from "../src/actions/outbox.js";
import {
  DEMO_ALERT_WORDS,
  DEMO_NO_NEWS,
  DEMO_NOTHING_REASON,
  DEMO_WELCOME,
} from "../src/agent/models/demo.js";
import { ALERTS_OFF_TEXT, ALERTS_ON_TEXT, CANCEL_PLAN_LINE } from "../src/alerts/wording.js";
import { nowPaidText } from "../src/billing/wording.js";
import { loadConfig } from "../src/config.js";
import { FULL_LEAVES_OUT, FULL_NOT_A_QUOTE } from "../src/estimate/wording.js";
import { matchesText } from "../src/searches/wording.js";

// The plan texts are built from the settings; the journey runs on the defaults.
const PLAN_SETTINGS = loadConfig({ AMBARON_ENV: "development" } as NodeJS.ProcessEnv);

let run: DemoRun;
const printed: string[] = [];
beforeAll(async () => {
  run = await runDemo({ print: (line) => printed.push(line) });
}, 60_000);

/** Ambaron's texts in a part, each as one string of its lines. */
const fromAmbaron = (part: DemoPart | undefined) =>
  (part?.texts ?? []).filter((text) => text.who === "ambaron").map((text) => text.lines.join("\n"));
const photosIn = (text: string) => text.split("\n").filter((line) => line.startsWith("[photo: "));
const part = (n: number) => run.parts[n - 1];
/** The middle dot of a card's lines, written as an escape so this file stays ASCII. */
const DOT = " \u00b7 ";

describe("the demo's journey", () => {
  it("has the eleven parts, each with a heading of one line", () => {
    expect(run.parts).toHaveLength(11);
    for (const each of run.parts) {
      expect(each.heading).not.toContain("\n");
      expect(printed).toContain(`${run.parts.indexOf(each) + 1}. ${each.heading}`);
    }
  });

  it("1: signs up by email, and code answers the sign-up text alone with the welcome and the card", () => {
    expect(part(1)?.texts).toEqual([
      { who: "buyer", lines: ["Hi Ambaron! My sign-up code is [code from the page]"] },
      { who: "ambaron", lines: [WELCOME_TEXT] },
      { who: "ambaron", lines: [CONTACT_CARD_LINE] },
    ]);
    expect(part(1)?.notes.at(-1)).toBe(
      "code answered the sign-up text alone, with no model run: its fixed welcome, then the line's contact card (shared) and its line",
    );
    // The stand-in's own welcome is for a thread code's welcome did not reach, and none is here.
    expect(printed.join("\n")).not.toContain(DEMO_WELCOME);
  });

  it("2: reads the saved search back in fixed words, before its first cards with photos", () => {
    const [readBack] = fromAmbaron(part(2));
    expect(fromAmbaron(part(2))).toHaveLength(1);
    expect(readBack).toMatch(/^Watching for: CR-V or RAV4 from Honda or Toyota\.\n/);
    expect(readBack).toContain("Asking price under $30,000. Within 50 miles of 33101.");
    expect(readBack).toContain(
      "I check once a day and text you when something is worth a look.\n\nHere are the newest matches.",
    );
    const cards = readBack?.indexOf("Here are the newest matches.") ?? -1;
    expect(readBack?.slice(cards)).toMatch(/\n(?:\[photo: [^\n]+\]\n)?1\. /);
    expect(readBack).toMatch(/^3\. /m);
    for (const photo of photosIn(readBack ?? "")) {
      expect(photo).toMatch(/^\[photo: https:\/\/photos\.ambaron\.test\/cars\//);
    }
    // Each card carries code's full out-the-door estimate, straight after the price lines: the
    // stand-in's Miami dealers are in Florida, and so is the buyer's ZIP code. The first car's
    // dealer lists its fee in the price with fees; the second's does not, so its line carries
    // the typical range.
    expect(readBack).toContain(
      `1. 2019 Honda CR-V EX\n$25,920${DOT}4,000 miles\n$26,719 with dealer fees\nOut the door: about $28,500 to $28,800\n`,
    );
    expect(readBack).toContain(
      `2. 2020 Toyota RAV4 LE\n$29,049${DOT}11,331 miles\nOut the door: about $30,900 to $31,200\n`,
    );
    expect(readBack?.match(/^Out the door: about /gm)).toHaveLength(3);
    // The buyer is on the free plan: no card carries a line of flags.
    expect(readBack).not.toContain("Flags:");
  });

  it("3: answers about one car in words with no figure, then texts the next cards with pages", () => {
    const [about, more] = fromAmbaron(part(3));
    expect(about).toMatch(/^That one is at [A-Z][\w ]+, in [A-Z][\w ]+\./);
    expect(about).not.toMatch(/\d/);
    expect(more).toMatch(/^4\. /m);
    expect(more).toContain("https://dealers.ambaron.test/");
    const cards = (more ?? "").match(/^\d+\. /gm) ?? [];
    expect(cards.length).toBeGreaterThan(0);
    expect(more?.endsWith(matchesText(cards.length))).toBe(true);
    // Each card carries its out-the-door line straight after the price, worked by hand for ZIP
    // 33101 (Miami-Dade, 1% surtax on $5,000 = $50), the plate not known ($80 to $391):
    // - car 4's dealer adds a fee of $999: $27,419 + $999 + 6% of $28,418 ($1,705) + $50, so
    //   $30,254 to $30,565;
    // - car 5's dealer does not disclose one, so the typical $1,000 to $1,300: $29,048 + fee +
    //   $1,803 to $1,821 + $50, so $31,981 to $32,610;
    // - car 6's price includes it: $29,816 + $1,789 + $50, so $31,735 to $32,046.
    expect(more).toContain(
      `4. 2020 Honda CR-V LX\n$27,419${DOT}55,317 miles\nOut the door: about $30,300 to $30,600\n`,
    );
    expect(more).toContain(
      `5. 2021 Toyota RAV4 Adventure\n$29,048${DOT}62,648 miles\nOut the door: about $32,000 to $32,600\n`,
    );
    expect(more).toContain(
      `6. 2022 Honda CR-V EX\n$29,816${DOT}37,951 miles\nOut the door: about $31,700 to $32,000\n`,
    );
    expect(more?.match(/^Out the door: about /gm)).toHaveLength(cards.length);
  });

  it("4: alerts on two new cars, then sends nothing for a check with no news and for one the wishes rule out", () => {
    const [alert, ...rest] = fromAmbaron(part(4));
    expect(rest).toEqual([]);
    expect(photosIn(alert ?? "")).toHaveLength(2);
    expect(alert).toContain("2023 Honda CR-V EX\n$27,400");
    expect(alert).toContain("2022 Toyota RAV4 XLE\n$26,900");
    expect(alert?.endsWith(DEMO_ALERT_WORDS.new)).toBe(true);
    expect(part(4)?.notes).toContain("nothing new: no event, no model run, nothing was sent");
    expect(part(4)?.notes).toContain(`the alert run sent nothing: ${DEMO_NOTHING_REASON}`);
    expect(run.modelAnswers).toContain("send_nothing");
  });

  it("5: sends one alert for the price drop and one for the car that is gone", () => {
    const [drop, gone, ...rest] = fromAmbaron(part(5));
    expect(rest).toEqual([]);
    expect(drop).toContain("$26,500");
    expect(drop).toContain("Down $900 from $27,400");
    expect(drop?.endsWith(DEMO_ALERT_WORDS.price_drop)).toBe(true);
    expect(gone).toBe(
      `2022 Toyota RAV4 XLE at Coral Way Auto is no longer listed.\n\n${DEMO_ALERT_WORDS.gone}`,
    );
  });

  it("6: sends no notice and sells nothing at the thirtieth text, and an alert still comes", () => {
    // Every buyer has the paid allowance now, so the thirtieth text is answered as any other.
    const [answer, alert, ...rest] = fromAmbaron(part(6));
    expect(rest).toEqual([]);
    expect(answer).toBe(DEMO_NO_NEWS);
    expect(alert?.endsWith(DEMO_ALERT_WORDS.oneNew)).toBe(true);
    expect(photosIn(alert ?? "")).toHaveLength(1);
  });

  it("7: makes the checkout from the account page, texts no link, moves to the paid plan on the payment, and checks twice the next day", () => {
    expect(fromAmbaron(part(7))).toEqual([nowPaidText("owner_small", PLAN_SETTINGS)]);
    expect(fromAmbaron(part(7))).toEqual(["Welcome to Garage Individual! I now check more often."]);
    expect(part(7)?.texts.filter((text) => text.who === "buyer")).toEqual([]);
    expect(part(7)?.notes).toContain(
      "the account page's button made a checkout at the stand-in payment provider",
    );
    expect(part(7)?.notes).toContain("the buyer's plan is now owner_small");
    const checks = (part(7)?.notes ?? []).filter((line) => line.startsWith("check at "));
    expect(checks).toHaveLength(2);
    const days = checks.map((line) => /^check at (\w+, \w+ \d+),/.exec(line)?.[1]);
    expect(days[0]).toBeDefined();
    expect(days[1]).toBe(days[0]);
    expect(checks[0]).toMatch(/ 9:\d\d AM:/);
    expect(checks[1]).toMatch(/ 6:\d\d PM:/);
  });

  it("8: turns alerts off and on with no model run, and the check in between sends nothing", () => {
    // The buyer is on a paid plan by now, so the confirmation says how to cancel the plan.
    expect(fromAmbaron(part(8))).toEqual([
      `${ALERTS_OFF_TEXT} ${CANCEL_PLAN_LINE}`,
      ALERTS_ON_TEXT,
    ]);
    expect(part(8)?.notes).toContain("the check skipped the buyer: nothing was sent");
    expect(part(8)?.notes).toContain("no model was asked for STOP, the check or START");
  });

  it("9: shows the tax-only lines for a dealer across the state line, the all-in line for a far-away Florida dealer, and texts the items behind a card", () => {
    const [changed, breakdown, ...rest] = fromAmbaron(part(9));
    expect(rest).toEqual([]);
    // A dealer in Georgia: Florida's sales tax alone, and what it leaves out.
    expect(changed).toContain(
      [
        `$26,400${DOT}21,700 miles`,
        "With state sales tax: about $28,000",
        "Local taxes and fees not included",
        `Silver${DOT}Peach State Toyota`,
        `352 miles away${DOT}listed today`,
      ].join("\n"),
    );
    // A Florida dealer 298 miles away, past the 150 miles from which shipping counts: one all-in
    // line in place of the out-the-door one, worked by hand for ZIP 33101 (Miami-Dade), the
    // dealer's own fee of $699 and the plate not known: $25,900 + $699 + 6% of $26,599 ($1,596)
    // + $50 + $80 to $391, and the typical $450 to $850 for a haul of 251 to 450 miles, so
    // $28,775 to $29,486, to the nearest $100.
    expect(changed).toContain(
      [
        "2022 Honda CR-V EX-L",
        `$25,900${DOT}24,300 miles`,
        "$26,599 with dealer fees",
        "All in, with shipping: about $28,800 to $29,500",
        `Blue${DOT}First Coast Honda`,
        `298 miles away${DOT}listed today`,
      ].join("\n"),
    );
    // Every other car in it is at a nearby Florida dealer and carries the full line.
    const cards = (changed ?? "")
      .split(/\n(?=\[photo: |\d+\. )/)
      .filter((card) => /^\d+\. /.test(card));
    expect(cards.length).toBeGreaterThan(2);
    for (const card of cards) {
      expect(card).toMatch(
        card.includes("Peach State Toyota")
          ? /\nWith state sales tax: /
          : card.includes("First Coast Honda")
            ? /\nAll in, with shipping: about /
            : /\nOut the door: about /,
      );
    }
    // The buyer is on a paid plan now, so a card whose car code flags ends its facts with the line. The
    // Georgia dealer's fee is not held to Florida's typical range, and the stand-in lists no
    // recall for a RAV4, so that card has none. The far-away CR-V's dealer lists its fee, and
    // the stand-in's three campaigns for a 2022 CR-V carry no park warning, so under
    // FLAG_RECALLS=park_warning its card has no flags line: shipping changes only the estimate.
    expect(
      cards.map((card) => card.split("\n").filter((line) => line.startsWith("Flags: "))),
    ).toEqual([[], [], ["Flags: dealer fee not listed"]]);
    expect(changed?.match(/^All in, with shipping: /gm)).toHaveLength(1);
    // The buyer asks; the stand-in model calls the tool, and code texts every item.
    expect(breakdown).toBe(
      [
        "What the 2019 Honda CR-V EX would cost out the door:",
        "Price: $25,920",
        "Dealer's fee, the dealer's own figure: $799",
        "Florida sales tax, 6%: $1,603",
        "County surtax, 1% of the first $5,000 (Miami-Dade County): $50",
        "Title and registration: $80 to $97 if you move a plate you have, or $356 to $391 for a new plate",
        "Total: $28,452 to $28,763",
        "Title and registration cover both cases, since it is not known whether you have a plate to move.",
        FULL_LEAVES_OUT,
        FULL_NOT_A_QUOTE,
      ].join("\n"),
    );
    expect(part(9)?.notes).toContain(
      "the model called: out_the_door; (no call); code texted every figure",
    );
  });

  it("10: ends each card of a paying buyer's new search with the flags code found, where the free plan's had none", () => {
    const [readBack, ...rest] = fromAmbaron(part(10));
    expect(rest).toEqual([]);
    expect(readBack).toMatch(
      /^Watching for: Honda CR-V\.\nAsking price under \$27,000\. Within 50 miles of 33101\.\n/,
    );
    // Worked by hand from the stand-ins. The 2023 CR-V the demo added is at a Florida dealer that
    // does not disclose its fee; the stand-in recalls list one campaign for a 2023 CR-V with no
    // park warning, which is no flag under FLAG_RECALLS=park_warning. The 2019 CR-V is a former
    // rental whose dealer lists a $799 fee, inside the typical range, and three campaigns, one
    // with a park warning, are listed for a 2019: the demo's one card with the recall flag.
    expect(readBack).toContain(
      [
        "4. 2023 Honda CR-V EX",
        `$26,500${DOT}18,250 miles`,
        "Out the door: about $29,300 to $29,900",
        `Blue${DOT}Bayside Motors`,
        `4 miles away${DOT}listed 7 days ago`,
        "Flags: dealer fee not listed",
      ].join("\n"),
    );
    expect(readBack).toContain(
      [
        "5. 2019 Honda CR-V EX",
        `$25,920${DOT}4,000 miles`,
        "$26,719 with dealer fees",
        "Out the door: about $28,500 to $28,800",
        `Gray${DOT}Bayside Motors`,
        `4 miles away${DOT}listed 8 days ago`,
        "Flags: 3 recalls on this model year, with a park warning among them, former rental",
        "No photos from the dealer yet",
      ].join("\n"),
    );
    // The same 2019 CR-V's card on the free plan, in part 2.
    expect(fromAmbaron(part(2))[0]).toContain(
      [
        "1. 2019 Honda CR-V EX",
        `$25,920${DOT}4,000 miles`,
        "$26,719 with dealer fees",
        "Out the door: about $28,500 to $28,800",
        `Gray${DOT}Bayside Motors`,
        `4 miles away${DOT}listed today`,
        "No photos from the dealer yet",
      ].join("\n"),
    );
    expect(part(10)?.notes).toContain(
      "the same 2019 Honda CR-V EX's card in part 2, sent on the free plan, had no flags line",
    );
  });

  it("11: texts two cars side by side on a paid plan, each block as its card has it, and says what a free buyer gets", () => {
    const [comparison, ...rest] = fromAmbaron(part(11));
    expect(rest).toEqual([]);
    // Worked by hand from part 10's cards, which the buyer read as 4 and 5 a few minutes before,
    // so the numbers carry on. The 2023's estimate: $26,500 + the typical fee of $1,000 to $1,300
    // + 6% of $27,500 to $27,800 ($1,650 to $1,668) + $50 + $80 to $391, so $29,280 to $29,909;
    // the 2019's is part 9's, $28,452 to $28,763, whose high end is more than $100 under the
    // 2023's low end. The 2019 is $580 cheaper and has 14,250 fewer miles.
    expect(comparison).toBe(
      [
        "Side by side:",
        "",
        "4. 2023 Honda CR-V EX",
        `$26,500${DOT}18,250 miles`,
        "Out the door: about $29,300 to $29,900",
        "Bayside Motors, 4 miles away",
        "Flags: dealer fee not listed",
        "",
        "5. 2019 Honda CR-V EX",
        `$25,920${DOT}4,000 miles`,
        "Out the door: about $28,500 to $28,800",
        "Bayside Motors, 4 miles away",
        "Flags: 3 recalls on this model year, with a park warning among them, former rental",
        "",
        "Lowest price: the 2019 Honda CR-V EX, by $580.",
        "Fewest miles: the 2019 Honda CR-V EX, by 14,250 miles.",
        "Newest: the 2023 Honda CR-V EX.",
        "Lowest out the door: the 2019 Honda CR-V EX.",
        "",
        "These figures are from the listings and my estimates, not a recommendation or the dealers' quotes.",
      ].join("\n"),
    );
    expect(part(11)?.notes).toContain(
      "the model called: compare_cars; (no call); code wrote every line from the two cars' stored rows, each as its card has it",
    );
    expect(part(11)?.notes).toContain(
      "a buyer on the free plan who asks the same is told by the model that comparisons are part of the paid plans; nothing is texted by code",
    );
  });

  it("prints no sign-up code, no plan link and nothing that said the demo went wrong", () => {
    const all = printed.join("\n");
    expect(all).not.toMatch(/sign-up code is (?!\[code from the page\])/);
    expect(all).not.toMatch(/[A-Z0-9]{4}-[A-Z0-9]{4}/);
    expect(all).not.toContain("payments.stand-in.test");
    expect(all).not.toContain("the demo expected");
  });
});
