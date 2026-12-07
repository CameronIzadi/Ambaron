// The buyer's whole journey on one machine, with nothing connected: an in-memory database,
// the stand-in texting, listings and payment providers, the scripted demo model
// (src/agent/models/demo.ts) and a clock this file moves. `npm run demo` prints it
// (scripts/demo.ts), and test/demo.test.ts runs it and checks the texts of each part, so the
// demo cannot drift from the code.
//
// Nothing secret is printed. The sign-up code is shown as a marker, as the router stores it,
// and a plan link as the placeholder the stored text keeps: the address the stand-in made is
// put back to the placeholder before a text is printed.

import { eq } from "drizzle-orm";
import { signUpText } from "../src/account/signups.js";
import type { ModelClient, ModelRequest, ModelResponse } from "../src/agent/model.js";
import { DemoModel } from "../src/agent/models/demo.js";
import { type Ambaron, createAmbaron } from "../src/app.js";
import { monthStartOnClock, textsRunSince } from "../src/billing/meter.js";
import { FakePayments } from "../src/billing/payments.js";
import { planName } from "../src/billing/plan-names.js";
import { loadConfig } from "../src/config.js";
import { ManualClock } from "../src/core/clock.js";
import { customers, searches } from "../src/db/schema.js";
import { customerScope, type Scope } from "../src/db/scope.js";
import type { FakeCar } from "../src/listings/fake.js";
import type { CheckPass } from "../src/searches/check.js";

/** One text of the journey, as the buyer would see it. */
export interface DemoText {
  who: "buyer" | "ambaron";
  /** Its lines: a photo as `[photo: <address>]`, then the card's lines and the words. */
  lines: string[];
}

/** One part of the journey: its heading, what happened, and the texts in order. */
export interface DemoPart {
  heading: string;
  /** Lines that say what code did where no text shows it. */
  notes: string[];
  texts: DemoText[];
}

export interface DemoRun {
  parts: DemoPart[];
  /** Each answer the stand-in model gave, in order: the tools it called, or "(no call)". */
  modelAnswers: string[];
}

/** The buyer's number: in the 555-01xx range kept for fiction. */
export const DEMO_BUYER = "+15550100111";
/** What the buyer types on the start page. A made-up address. */
export const DEMO_EMAIL = "maya@example.com";
/** Monday 2 November 2026, 10:00 in New York, where the stand-in's cars are. */
const START = "2026-11-02T15:00:00.000Z";
const TIMEZONE = "America/New_York";
const PHOTO_BASE = "https://photos.ambaron.test";
const PAGE_BASE = "https://dealers.ambaron.test";
/**
 * The texting provider's id for the buyer's chat, made up: a card is shared only into a known
 * chat, and an id is taken only as a UUID.
 */
const DEMO_CHAT = "0d3e5f7a-1b2c-4d6e-8f90-a1b2c3d4e5f6";

/** Stands in front of the demo model and notes each answer, so the journey can show when none was asked. */
class WatchedModel implements ModelClient {
  readonly answers: { request: ModelRequest; response: ModelResponse }[] = [];
  private readonly inner = new DemoModel();

  async respond(request: ModelRequest): Promise<ModelResponse> {
    const response = await this.inner.respond(request);
    this.answers.push({ request, response });
    return response;
  }
}

/** A made-up car for the stand-in to list now, with a full set of photos on its own host. */
function madeUpCar(
  over: Partial<FakeCar> & { slug: string; dealerPath: string },
): Partial<FakeCar> {
  const { slug, dealerPath, ...rest } = over;
  return {
    inventory_type: "used",
    title_status: "clean",
    previous_use: "personal",
    photo_urls: Array.from({ length: 12 }, (_, i) => `${PHOTO_BASE}/cars/${slug}/${i + 1}.jpg`),
    vdp_url: `${PAGE_BASE}/${dealerPath}/inventory/${slug}`,
    ...rest,
  };
}

export async function runDemo(options: { print?: (line: string) => void } = {}): Promise<DemoRun> {
  const print = options.print ?? (() => {});
  const clock = new ManualClock(START);
  const model = new WatchedModel();
  const config = loadConfig({
    AMBARON_ENV: "development",
    // On, as in production: the buyer's first text must carry the code the start page gave.
    SIGNUP_REQUIRED: "on",
    // A card is set up for the line, so the welcome is followed by it, as a buyer would see.
    CONTACT_CARD: "on",
  } as NodeJS.ProcessEnv);
  // The check's pace of provider requests runs on the script's time too: a wait moves it on
  // and returns, so a week of checks takes seconds and the stand-in is still asked in pace.
  let paceAt = 0;
  const checkPace = {
    now: () => paceAt,
    sleep: async (ms: number) => {
      paceAt += ms;
    },
  };
  // The demo's buyer texts as a member: who may text is the app's gate, not the demo's.
  const ambaron = createAmbaron(config, {
    clock,
    model,
    checkPace,
    mayTextFor: async () => true,
  });
  await ambaron.migrate();
  try {
    return await journey(ambaron, clock, model, print);
  } finally {
    await ambaron.close();
  }
}

async function journey(
  ambaron: Ambaron,
  clock: ManualClock,
  model: WatchedModel,
  print: (line: string) => void,
): Promise<DemoRun> {
  const listings = ambaron.fakeListings;
  const payments = ambaron.fakePayments;
  if (!ambaron.fakes || !listings || !payments) {
    throw new Error("the demo expects the stand-in providers");
  }
  const messaging = ambaron.fakes.messaging;
  const parts: DemoPart[] = [];
  let part: DemoPart | undefined;
  let shown = 0;
  let texted = 0;
  let scope: Scope | undefined;

  const begin = (heading: string) => {
    part = { heading, notes: [], texts: [] };
    parts.push(part);
    print("");
    print(`${parts.length}. ${heading}`);
    print("");
  };
  const note = (line: string) => {
    part?.notes.push(line);
    print(`  (${line})`);
  };
  const show = (who: DemoText["who"], lines: string[]) => {
    part?.texts.push({ who, lines });
    const [first = "", ...rest] = lines;
    print(`  ${who === "buyer" ? "Buyer:  " : "Ambaron:"}  ${first}`);
    for (const line of rest) {
      print(`            ${line}`);
    }
  };
  /** Prints the texts sent since the last call, as the buyer's phone would show them. */
  const showSent = () => {
    for (const entry of messaging.sent.slice(shown)) {
      const lines = (
        entry.message.parts ?? [
          { type: "text" as const, value: entry.message.body },
          ...(entry.message.media ?? []).map((media) => ({
            type: "media" as const,
            url: media.url,
          })),
        ]
      ).flatMap((piece) =>
        piece.type === "media"
          ? [`[photo: ${piece.url}]`]
          : piece.type === "picture"
            ? [`[picture: ${piece.filename}]`]
            : piece.value.split("\n"),
      );
      show("ambaron", lines);
    }
    shown = messaging.sent.length;
  };
  const buyerTexts = async (body: string, printed = body, quiet = false) => {
    texted += 1;
    if (!quiet) {
      show("buyer", [printed]);
    }
    const taken = await ambaron.router.ingestExternal({
      type: "message.received",
      source: "demo",
      externalId: `demo-text-${texted}`,
      channel: "imessage",
      from: DEMO_BUYER,
      body,
      chatId: DEMO_CHAT,
      sentAt: clock.now().toISOString(),
    });
    await ambaron.inlineQueue?.drain();
    if (taken.status === "accepted" && !scope) {
      scope = customerScope(ambaron.db, taken.customerId);
    }
    if (quiet) {
      shown = messaging.sent.length;
    } else {
      showSent();
    }
  };
  const buyer = (): Scope => {
    if (!scope) {
      throw new Error("the demo expected the buyer's account to exist");
    }
    return scope;
  };
  const answersSince = (from: number) =>
    model.answers
      .slice(from)
      .map(({ response }) => response.toolCalls.map((call) => call.name).join(", ") || "(no call)");
  /** Moves the clock to the running search's next check time, as housekeeping set it. */
  const toNextCheck = async () => {
    const next = async () => {
      const [row] = await buyer().run((tx) =>
        tx.select({ at: searches.nextCheckAt }).from(searches).where(eq(searches.status, "active")),
      );
      return row?.at ?? null;
    };
    let at = await next();
    if (!at) {
      // A search just made active is given its first check time by the next pass.
      await ambaron.housekeeping();
      at = await next();
    }
    if (!at) {
      throw new Error("the demo expected a running search with a check time");
    }
    const wait = at.getTime() - clock.now().getTime();
    if (wait > 0) {
      clock.advanceMinutes(wait / 60_000);
    }
  };
  /** Runs housekeeping, which runs the check that is due, and says when it ran. */
  const check = async (): Promise<CheckPass> => {
    const pass = (await ambaron.housekeeping()).checks;
    await ambaron.inlineQueue?.drain();
    note(`check at ${onClock(clock.now())}: ${describe(pass)}`);
    return pass;
  };
  const later = (minutes: number) => clock.advanceMinutes(minutes);

  // 1. Sign-up.
  begin("Sign-up: an email on the start page, a code, and the first text");
  const signed = await ambaron.account.signUp(DEMO_EMAIL, undefined);
  if (!signed.ok) {
    throw new Error("the demo expected the sign-up to be taken");
  }
  note(`the buyer types ${DEMO_EMAIL} on the start page; the page gives a code and a text to send`);
  // The code is shown as the router stores it: a fixed marker in its place.
  const askedBeforeSignUp = model.answers.length;
  await buyerTexts(signUpText(signed.code), signUpText("[code from the page]"));
  note(
    model.answers.length === askedBeforeSignUp
      ? `code answered the sign-up text alone, with no model run: its fixed welcome, then the line's contact card (${messaging.cardsShared.length === 1 ? "shared" : "not shared"}) and its line`
      : "the demo expected no model run for the sign-up text",
  );

  // 2. The car the buyer wants.
  later(120);
  begin("The buyer texts the car they want: a saved search, read back, with photo cards");
  await buyerTexts(
    "I'm looking for a Honda CR-V or Toyota RAV4 under $30,000 near 33101, but not from Keystone Mazda.",
  );
  note("the search counts once that read-back is recorded as sent");

  // 3. One car, then more.
  later(10);
  begin("The buyer asks about one car, then to see more");
  await buyerTexts("Tell me more about the RAV4.");
  later(5);
  await buyerTexts("Show me more.");

  // 4. The scheduled check: news, then nothing, then nothing worth a text.
  await toNextCheck();
  begin("The next check finds two new cars; later checks find nothing worth a text");
  const crv = listings.add(
    madeUpCar({
      slug: "2023-honda-cr-v-ex-demo",
      dealerPath: "d1",
      year: 2023,
      make: "Honda",
      model: "CR-V",
      trim: "EX",
      price: 27_400,
      price_with_fees: 27_400,
      miles: 18_250,
      base_exterior_color: "Blue",
      exterior_color: "Aegean Blue Metallic",
      dealer_name: "Bayside Motors",
      city: "Miami",
      distance_miles: 4,
    }),
  );
  const rav4 = listings.add(
    madeUpCar({
      slug: "2022-toyota-rav4-xle-demo",
      dealerPath: "d2",
      year: 2022,
      make: "Toyota",
      model: "RAV4",
      trim: "XLE",
      price: 26_900,
      price_with_fees: 26_900,
      miles: 24_480,
      base_exterior_color: "Gray",
      exterior_color: "Magnetic Gray Metallic",
      dealer_name: "Coral Way Auto",
      city: "Coral Gables",
      distance_miles: 9,
    }),
  );
  note("the stand-in listings provider gains a 2023 Honda CR-V and a 2022 Toyota RAV4");
  let asked = model.answers.length;
  await check();
  showSent();
  note(`the alert run answered: ${answersSince(asked).join("; ")}`);

  await toNextCheck();
  let before = messaging.sent.length;
  asked = model.answers.length;
  await check();
  note(
    messaging.sent.length === before && model.answers.length === asked
      ? "nothing new: no event, no model run, nothing was sent"
      : "the demo expected nothing to be sent",
  );

  await toNextCheck();
  listings.add(
    madeUpCar({
      slug: "2024-honda-cr-v-sport-demo",
      dealerPath: "d6",
      year: 2024,
      make: "Honda",
      model: "CR-V",
      trim: "Sport",
      price: 29_100,
      price_with_fees: 29_100,
      miles: 9_800,
      base_exterior_color: "White",
      exterior_color: "Platinum White Pearl",
      dealer_name: "Keystone Mazda",
      city: "Homestead",
      distance_miles: 47,
    }),
  );
  note("the stand-in gains a CR-V at Keystone Mazda, the dealer the buyer asked to avoid");
  before = messaging.sent.length;
  asked = model.answers.length;
  await check();
  const passed = model.answers
    .slice(asked)
    .flatMap(({ response }) => response.toolCalls)
    .find((call) => call.name === "send_nothing");
  note(
    passed && messaging.sent.length === before
      ? `the alert run sent nothing: ${String(JSON.parse(passed.arguments).reason)}`
      : "the demo expected the alert run to send nothing",
  );

  // 5. A price drop and a car that is gone.
  await toNextCheck();
  begin("A car the buyer was shown drops in price, and another is sold: one alert each");
  listings.setPrice(crv.vin, 26_500);
  note("the CR-V's price at the stand-in drops from $27,400 to $26,500");
  await check();
  showSent();
  await toNextCheck();
  listings.sell(rav4.vin);
  note("the RAV4 is sold: the stand-in now lists it as sold");
  await check();
  showSent();

  // 6. The month's allowance.
  later(60);
  begin("The buyer reaches the month's 30 messages, and alerts keep coming");
  const counted = () =>
    buyer().run((tx) => textsRunSince(tx, { since: monthStartOnClock(clock.now(), TIMEZONE) }));
  const fillers = 29 - (await counted());
  for (let i = 0; i < fillers; i += 1) {
    later(1);
    await buyerTexts("Thanks!", "Thanks!", true);
  }
  note(`${fillers} more short texts back and forth, not shown, bring the month's count to 29`);
  later(1);
  await buyerTexts("Any news on my search?");
  await toNextCheck();
  listings.add(
    madeUpCar({
      slug: "2023-toyota-rav4-le-demo",
      dealerPath: "d3",
      year: 2023,
      make: "Toyota",
      model: "RAV4",
      trim: "LE",
      price: 27_950,
      price_with_fees: 27_950,
      miles: 15_120,
      base_exterior_color: "Red",
      exterior_color: "Ruby Flare Pearl",
      dealer_name: "Harbor Point Cars",
      city: "Hialeah",
      distance_miles: 14,
    }),
  );
  note("the stand-in gains a 2023 Toyota RAV4; an alert is not one of the buyer's messages");
  await check();
  showSent();

  // 7. A paid plan, chosen on the account page.
  later(60);
  begin(
    `The buyer chooses ${planName("owner_small")} on the account page, pays at the stand-in, and the next day has two checks`,
  );
  if (!scope) {
    throw new Error("the demo expected the buyer to have signed up");
  }
  // The account page asks the provider for the buyer's plan before it makes a checkout: the
  // stand-in answers that the buyer has no subscription, as Stripe would.
  payments.present.set(FakePayments.customerIdFor(scope.customerId), {
    plan: "free",
    providerSubscriptionId: null,
    status: "none",
  });
  const made = await ambaron.billing.planCheckout(scope.customerId, "owner_small", "quarter");
  const checkout = payments.checkouts.at(-1);
  if (made.kind !== "page" || !checkout) {
    throw new Error("the demo expected a checkout to have been made");
  }
  note("the account page's button made a checkout at the stand-in payment provider");
  later(5);
  await deliverPaid(ambaron, payments, checkout.providerCustomerId, clock.now());
  note("the stand-in payment provider reports the payment, signed as Stripe signs a delivery");
  showSent();
  const [plan] = await buyer().run((tx) => tx.select({ plan: customers.plan }).from(customers));
  note(`the buyer's plan is now ${plan?.plan ?? "unknown"}`);
  for (let i = 0; i < 2; i += 1) {
    await toNextCheck();
    await check();
    showSent();
  }

  // 8. Stop and start.
  later(30);
  begin("STOP turns unasked texts off with no model run, and START turns them back on");
  asked = model.answers.length;
  await buyerTexts("stop");
  await toNextCheck();
  listings.add(
    madeUpCar({
      slug: "2024-toyota-rav4-adventure-demo",
      dealerPath: "d5",
      year: 2024,
      make: "Toyota",
      model: "RAV4",
      trim: "Adventure",
      price: 29_400,
      price_with_fees: 29_400,
      miles: 7_300,
      base_exterior_color: "Green",
      exterior_color: "Lunar Rock",
      dealer_name: "Palm Grove Toyota",
      city: "Kendall",
      distance_miles: 33,
    }),
  );
  before = messaging.sent.length;
  await check();
  note(
    messaging.sent.length === before
      ? "the check skipped the buyer: nothing was sent"
      : "the demo expected nothing to be sent",
  );
  later(60);
  await buyerTexts("start");
  note(
    model.answers.length === asked
      ? "no model was asked for STOP, the check or START"
      : "the demo expected no model run",
  );

  // 9. The out-the-door estimate: a car across the state line, and the items behind one card.
  later(30);
  begin("The buyer looks further afield, and asks what one car would cost out the door");
  listings.add(
    madeUpCar({
      slug: "2023-toyota-rav4-xle-georgia-demo",
      dealerPath: "d7",
      year: 2023,
      make: "Toyota",
      model: "RAV4",
      trim: "XLE",
      price: 26_400,
      price_with_fees: 26_400,
      miles: 21_700,
      base_exterior_color: "Silver",
      exterior_color: "Silver Sky Metallic",
      dealer_name: "Peach State Toyota",
      city: "Valdosta",
      state: "GA",
      distance_miles: 352,
    }),
  );
  note(
    "the stand-in gains a 2023 Toyota RAV4 at a made-up dealer in Valdosta, Georgia, 352 miles away",
  );
  listings.add(
    madeUpCar({
      slug: "2022-honda-cr-v-ex-l-jacksonville-demo",
      dealerPath: "d8",
      year: 2022,
      make: "Honda",
      model: "CR-V",
      trim: "EX-L",
      price: 25_900,
      price_with_fees: 26_599,
      fee_disclosure: "itemized",
      miles: 24_300,
      base_exterior_color: "Blue",
      exterior_color: "Canyon River Blue Metallic",
      dealer_name: "First Coast Honda",
      city: "Jacksonville",
      state: "FL",
      distance_miles: 298,
    }),
  );
  note(
    "and a 2022 Honda CR-V at a made-up dealer in Jacksonville, Florida, 298 miles away: past the 150 miles from which a card counts shipping",
  );
  await buyerTexts("I'd drive further for the right car. Look up to 500 miles away.");
  note(
    "every card carries code's estimate: the full one at a nearby Florida dealer, the all-in one with a typical cost of shipping at the far-away Florida dealer, Florida's sales tax alone at the Georgia one",
  );
  later(10);
  asked = model.answers.length;
  await buyerTexts("What would the 2019 CR-V cost out the door?");
  note(`the model called: ${answersSince(asked).join("; ")}; code texted every figure`);

  // 10. Red flags on a paid plan: the same car's card, then and now.
  later(30);
  begin("On a paid plan, a second search: each card ends with the flags code found");
  await buyerTexts("I'm also looking for a Honda CR-V under $27,000 near 33101.");
  note(
    "code looked up the recalls the US safety agency lists for each card's model year, make and model when the search was saved; a recall flag is about the model year, never this one car",
  );
  const name = "2019 Honda CR-V EX";
  const onFree = parts[1] ? cardOf(parts[1], name) : [];
  const onPaid = part ? cardOf(part, name) : [];
  const flagsOf = (card: string[]) => card.find((line) => line.startsWith("Flags: "));
  note(
    onFree.length > 0 && onPaid.length > 0 && !flagsOf(onFree) && flagsOf(onPaid)
      ? `the same ${name}'s card in part 2, sent on the free plan, had no flags line`
      : "the demo expected the free plan's card to have no flags line and this one to have one",
  );

  // 11. The side-by-side comparison, a paid plan's.
  later(10);
  begin("On a paid plan, the buyer asks to compare two cars side by side");
  asked = model.answers.length;
  await buyerTexts("Compare the 2023 CR-V and the 2019 CR-V side by side.");
  note(
    `the model called: ${answersSince(asked).join("; ")}; code wrote every line from the two cars' stored rows, each as its card has it`,
  );
  note(
    "a buyer on the free plan who asks the same is told by the model that comparisons are part of the paid plans; nothing is texted by code",
  );

  return { parts, modelAnswers: answersSince(0) };
}

/**
 * The lines of the first card in a part's texts whose name line ends with this car's name: from
 * that line to the blank line or the photo that ends it.
 */
function cardOf(part: DemoPart, name: string): string[] {
  for (const text of part.texts) {
    const at = text.lines.findIndex((line) => line === name || line.endsWith(`. ${name}`));
    if (at >= 0) {
      const rest = text.lines.slice(at);
      const end = rest.findIndex((line, i) => i > 0 && (line === "" || line.startsWith("[photo:")));
      return end < 0 ? rest : rest.slice(0, end);
    }
  }
  return [];
}

/**
 * A paid checkout, delivered to the webhook route as Stripe would deliver it, for the provider
 * customer the checkout was made for. The stand-in is told first that the customer now has the
 * plan, as Stripe would say when asked.
 */
async function deliverPaid(
  ambaron: Ambaron,
  payments: FakePayments,
  providerCustomerId: string,
  at: Date,
): Promise<void> {
  payments.present.set(providerCustomerId, {
    plan: "owner_small",
    term: "quarter",
    providerSubscriptionId: "sub_demo",
    status: "active",
  });
  const event = {
    id: "evt_demo_plan",
    type: "checkout.session.completed",
    data: {
      object: {
        mode: "subscription",
        payment_status: "paid",
        customer: providerCustomerId,
        subscription: "sub_demo",
      },
    },
  };
  const signed = payments.signedDelivery(event, at);
  const answer = await ambaron.http.request("/webhooks/stripe", {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signed.signature },
    body: signed.body,
  });
  if (answer.status !== 200) {
    throw new Error("the demo expected the delivery to be taken");
  }
  await ambaron.inlineQueue?.drain();
}

/** The time on the buyer's clock, in a fixed shape. */
function onClock(at: Date): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: TIMEZONE,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(at);
}

function describe(pass: CheckPass): string {
  if (pass.found > 0) {
    return "found news, so an alert run decides";
  }
  if (pass.checked > 0) {
    return "asked the provider, found nothing new";
  }
  if (pass.held > 0) {
    return "held, with no provider call";
  }
  return "nothing was due for this buyer";
}
