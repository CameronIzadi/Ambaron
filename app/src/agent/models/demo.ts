import { FIRST_MESSAGE_NOTE } from "../context.js";
import {
  lastSaid,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
  stateNoteOf,
  type ToolCall,
  withoutSentLine,
} from "../model.js";

let counter = 0;
function toolCall(name: string, args: Record<string, unknown>): ToolCall {
  counter += 1;
  return { id: `demo_${counter}`, name, arguments: JSON.stringify(args) };
}

function reply(text: string): ModelResponse {
  return { toolCalls: [toolCall("reply_to_customer", { text, finished: true })] };
}

/**
 * The welcome for a buyer's first text when code's own welcome did not go out (the note then
 * asks the model to say who it is). Its words are this stand-in's, as a real model's would be.
 */
export const DEMO_WELCOME =
  "Welcome to Ambaron, the AI advocate for car buyers. Tell me the car you want and your ZIP code, and I will watch the listings for you.";

/** What the stand-in says when nothing in its script fits. */
export const DEMO_FALLBACK =
  "I can watch car listings for you, remember what you tell me and keep a list of things to do. What would you like?";

/** The stand-in's answer when the buyer asks for news: a check texts it when there is some. */
export const DEMO_NO_NEWS =
  "Nothing new since my last text. I will text you as soon as a check finds something worth a look.";

/**
 * The stand-in's words for an alert, by the kinds of news it carries. No figure, price, link or
 * fact about a car: code writes those on the cards, and replaces a message that holds one.
 */
export const DEMO_ALERT_WORDS = {
  new: "These just came up and fit what you asked for.",
  oneNew: "This one just came up and fits what you asked for.",
  price_drop: "The price came down on a car I showed you.",
  gone: "A car I showed you is no longer listed.",
  mixed: "Here is an update on your search.",
} as const;

/** The reason the stand-in gives when every car of a check is at a dealer the buyer ruled out. */
export const DEMO_NOTHING_REASON =
  "Every car of this check is at a dealer the buyer asked to avoid.";

/**
 * A stand-in for the language model, for the local demo only (`npm run demo`). It reads what
 * it is given (the buyer's last words, the state note, a tool's answer, an alert run's note) and
 * answers from a short fixed script, so the whole journey can be seen without an API key. It
 * is not smart, it decides nothing code should decide, and it is never used when
 * OPENAI_API_KEY is set.
 */
export class DemoModel implements ModelClient {
  async respond(request: ModelRequest): Promise<ModelResponse> {
    const offered = new Set(request.tools.map((tool) => tool.name));
    if (offered.has("send_alert")) {
      return alertTurn(request);
    }

    // The note code wrote stands last in a run's first question. It is not what was said.
    const last = lastSaid(request);

    // After a tool result: decide the next step from what the tool said.
    if (last?.role === "tool") {
      const result = safeParse(last.content);
      const previous = findLastCalls(request);
      // A fact was saved a moment ago: greet the buyer by their name, or say it is kept.
      const saved = previous.find((call) => call.name === "update_card");
      if (saved && result.ok === true) {
        const fact = safeParse(saved.arguments);
        return fact.field === "name" && typeof fact.value === "string"
          ? reply(`Nice to meet you, ${fact.value}. What can I do for you?`)
          : reply("Got it, I will remember that.");
      }
      const listed = previous.find((call) => call.name === "create_task");
      if (listed && result.ok === true) {
        return reply("It is on your list.");
      }
      const paid = previous.find((call) => call.name === "propose_payment");
      if (paid && result.status === "waiting_for_buyer_approval") {
        return reply("Nothing is paid until you approve it on that page.");
      }
      // A car's stored facts: answer in words, with no figure. Code puts every figure on a card.
      const looked = previous.find((call) => call.name === "car_details");
      if (looked) {
        const car = (result.car ?? {}) as Record<string, unknown>;
        return result.ok === true && typeof car.dealer_name === "string"
          ? reply(
              `That one is at ${car.dealer_name}, in ${String(car.dealer_city ?? "town")}. Its page is in the cards I send. Want to see more like it?`,
            )
          : reply("I could not find that car. Which one do you mean?");
      }
      // save_search, change_search, show_matches, out_the_door, compare_cars and upgrade_to_plus
      // text the buyer themselves. When one was
      // refused, say so in a line rather than go quiet.
      if (result.ok === false) {
        return reply("Sorry, that did not work. Could you say it another way?");
      }
      return { toolCalls: [] };
    }

    // The buyer's words, without the line code puts in front of them to say when the buyer sent
    // them. The last thing in the conversation may be a fixed text code sent just before this
    // run, such as the notice at the month's allowance, so the buyer's newest message is read.
    const said = [...request.messages].reverse().find((message) => message.role === "user");
    const text = said?.role === "user" ? withoutSentLine(said.content) : "";
    const known = knownOf(request);

    // A report from outside: tell the buyer what it says.
    if (text.startsWith("[This is a report from outside")) {
      const report = safeParse(text.slice(text.indexOf("{")));
      return reply(
        typeof report.summary === "string" && report.summary.trim()
          ? report.summary
          : "An update came in for you.",
      );
    }

    // "Hi, I'm Maya": save the buyer's name, then greet them (next turn).
    const named = /\bI(?:'m| am) ([A-Z][a-z]+)\b/.exec(text);
    if (offered.has("update_card") && named?.[1]) {
      return { toolCalls: [toolCall("update_card", { field: "name", value: named[1] })] };
    }

    // "I'm looking for a Honda CR-V or Toyota RAV4 under $30,000 near 33101, but not from
    // Keystone Mazda": the fields of a search, and what they cannot hold as a wish.
    const wanted = /\blooking for an? (.+?) under \$([\d,]+) near (\d{5})\b/i.exec(text);
    if (offered.has("save_search") && wanted?.[1] && wanted[2] && wanted[3]) {
      const cars = wanted[1].split(/\s+or\s+|,\s*/).map((car) => car.trim().split(/\s+/));
      const avoid = /\bnot from ([A-Z][\w&' ]*?)\s*[,.!?]*$/i.exec(text)?.[1];
      return {
        toolCalls: [
          toolCall("save_search", {
            postal_code: wanted[3],
            makes: [...new Set(cars.map((words) => words[0] ?? ""))].filter(Boolean),
            models: cars.map((words) => words.slice(1).join(" ")).filter(Boolean),
            price_max: Number(wanted[2].replaceAll(",", "")),
            ...(avoid ? { wishes: `not from ${avoid}` } : {}),
          }),
        ],
      };
    }

    // "Tell me more about the RAV4": the first car shown lately whose model the buyer named.
    const about = /\b(?:tell me (?:more )?about|what about) the ([\w-]+)/i.exec(text);
    if (offered.has("car_details") && about?.[1]) {
      const name = about[1].toLowerCase();
      const car = listOf(known.cars_shown_recently).find(
        (entry) => String(entry.model ?? "").toLowerCase() === name,
      );
      if (typeof car?.listing_id === "string") {
        return { toolCalls: [toolCall("car_details", { listing_id: car.listing_id })] };
      }
    }

    // "What would the 2019 CR-V cost out the door?": code texts the items of that car's estimate.
    // The plate is null, as a real model gives it, since the buyer has said nothing of one.
    const costOf = /\bwhat would the (\d{4}) ([\w-]+) cost out the door\b/i.exec(text);
    if (offered.has("out_the_door") && costOf?.[1] && costOf[2]) {
      const [, year, model] = costOf;
      const car = listOf(known.cars_shown_recently).find(
        (entry) =>
          String(entry.year) === year &&
          String(entry.model ?? "").toLowerCase() === model.toLowerCase(),
      );
      if (typeof car?.listing_id === "string") {
        return {
          toolCalls: [toolCall("out_the_door", { listing_id: car.listing_id, plate: null })],
        };
      }
    }

    // "Compare the 2023 CR-V and the 2019 CR-V side by side": code texts the two cars side by
    // side on a paid plan, and tells the model it is a paid plan's on the free plan. The stand-in
    // types no figure of either.
    const compared = /\bcompare the (\d{4}) ([\w-]+) and the (\d{4}) ([\w-]+)\b/i.exec(text);
    if (offered.has("compare_cars") && compared) {
      const shown = listOf(known.cars_shown_recently);
      const pick = (year: string | undefined, model: string | undefined) =>
        shown.find(
          (entry) =>
            String(entry.year) === year &&
            String(entry.model ?? "").toLowerCase() === (model ?? "").toLowerCase(),
        )?.listing_id;
      const ids = [pick(compared[1], compared[2]), pick(compared[3], compared[4])];
      if (ids.every((id) => typeof id === "string")) {
        return { toolCalls: [toolCall("compare_cars", { listing_ids: ids })] };
      }
    }

    // "Look up to 500 miles away": the running search's radius, changed.
    const radius = /\blook up to ([\d,]+) miles\b/i.exec(text);
    if (offered.has("change_search") && radius?.[1]) {
      const search = listOf(known.buyer_searches).find((entry) => entry.status === "active");
      if (typeof search?.search_id === "string") {
        return {
          toolCalls: [
            toolCall("change_search", {
              search_id: search.search_id,
              radius_miles: Number(radius[1].replaceAll(",", "")),
            }),
          ],
        };
      }
    }

    // "Show me more": the best cars of the running search not shown yet.
    if (offered.has("show_matches") && /\bshow me more\b/i.test(text)) {
      const search = listOf(known.buyer_searches).find((entry) => entry.status === "active");
      if (typeof search?.search_id === "string") {
        return { toolCalls: [toolCall("show_matches", { search_id: search.search_id })] };
      }
    }

    // "Start my free quarter": the Buying Pass's free quarter, which code checks and starts.
    if (offered.has("redeem_free_quarter") && /\b(free quarter|90 days of plus)\b/i.test(text)) {
      return { toolCalls: [toolCall("redeem_free_quarter", {})] };
    }

    // "Any news on my search?": code texts the news itself, so there is nothing to add here.
    if (/\bany news\b/i.test(text)) {
      return reply(DEMO_NO_NEWS);
    }
    if (/^\s*(?:thanks|thank you)\b/i.test(text)) {
      return reply("You're welcome.");
    }

    // "... my shoe size is 8": save the fact, then say so (next turn).
    const fact = /\bmy ([a-z ]{2,40}?) is ([\w.$ ]{1,40}?)[.!]*$/i.exec(text);
    if (offered.has("update_card") && fact?.[1] && fact[2]) {
      return {
        toolCalls: [toolCall("update_card", { field: fact[1].trim(), value: fact[2].trim() })],
      };
    }

    // "... remind me to renew my parking permit": keep it as a task.
    const task = /\bremind me to (.{3,180}?)[?.!]*$/i.exec(text);
    if (offered.has("create_task") && task?.[1]) {
      return { toolCalls: [toolCall("create_task", { title: task[1].trim() })] };
    }

    // "... pay Halo Nails $45 for my manicure": ask to pay. Code sends the buyer the page to tap.
    const payment =
      /\bpay (?:my )?([A-Za-z][\w' ]{0,60}?) \$(\d{1,5})(?: for (.{1,180}?))?[?.!]*$/i.exec(text);
    if (offered.has("propose_payment") && payment?.[1] && payment[2]) {
      return {
        toolCalls: [
          toolCall("propose_payment", {
            amount_cents: Number(payment[2]) * 100,
            payee: payment[1].trim(),
            reason: payment[3]?.trim() || "what the buyer asked for",
          }),
        ],
      };
    }

    if (offered.has("reply_to_customer")) {
      // Only when the note asks it to say who it is: after code's welcome it must not again.
      return reply(
        stateNoteOf(request).includes(FIRST_MESSAGE_NOTE) ? DEMO_WELCOME : DEMO_FALLBACK,
      );
    }
    return { toolCalls: [] };
  }
}

/**
 * One turn of an alert run. The stand-in reads the note code wrote: it leaves out a car at a
 * dealer the search's wishes rule out, sends nothing when that leaves none, and otherwise sends
 * the first three as the check ranked them, with words for the kinds of news. Once a tool has
 * answered it says nothing more: either tool ends the run when it answers ok.
 */
function alertTurn(request: ModelRequest): ModelResponse {
  const last = lastSaid(request);
  if (last?.role === "tool") {
    return { toolCalls: [] };
  }
  const note = request.messages.find(
    (message) => message.role === "user" && message.content.includes("The cars, best first"),
  );
  const content = note?.role === "user" ? note.content : "";
  const search = safeParse(between(content, "The search, as stored:\n", "\n\nThe cars"));
  const cars = listOf(parseJson(between(content, "within each kind of news:\n")));
  const wishes = typeof search.wishes === "string" ? search.wishes.toLowerCase() : "";
  const fits = cars.filter((car) => {
    const dealer = typeof car.dealer_name === "string" ? car.dealer_name.toLowerCase() : "";
    return !(dealer && wishes.includes(`not from ${dealer}`));
  });
  if (fits.length === 0) {
    return { toolCalls: [toolCall("send_nothing", { reason: DEMO_NOTHING_REASON })] };
  }
  const chosen = fits.slice(0, 3);
  const kinds = new Set(chosen.map((car) => car.kind));
  const only = kinds.size === 1 ? [...kinds][0] : undefined;
  const message =
    only === "new"
      ? chosen.length === 1
        ? DEMO_ALERT_WORDS.oneNew
        : DEMO_ALERT_WORDS.new
      : only === "price_drop"
        ? DEMO_ALERT_WORDS.price_drop
        : only === "gone"
          ? DEMO_ALERT_WORDS.gone
          : DEMO_ALERT_WORDS.mixed;
  return {
    toolCalls: [
      toolCall("send_alert", { listing_ids: chosen.map((car) => car.listing_id), message }),
    ],
  };
}

/** What the state note says the run knows, from its JSON. */
function knownOf(request: ModelRequest): Record<string, unknown> {
  const note = stateNoteOf(request);
  const marker = "What you know, as JSON:\n";
  const at = note.indexOf(marker);
  return at < 0 ? {} : safeParse(note.slice(at + marker.length));
}

/** The text after `start` and before `end`, or to the end when no `end` is given or found. */
function between(text: string, start: string, end?: string): string {
  const from = text.indexOf(start);
  if (from < 0) {
    return "";
  }
  const to = end === undefined ? -1 : text.indexOf(end, from + start.length);
  return text.slice(from + start.length, to < 0 ? undefined : to);
}

function listOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null,
      )
    : [];
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function safeParse(text: string): Record<string, unknown> {
  const value = parseJson(text);
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function findLastCalls(request: ModelRequest): ToolCall[] {
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const message = request.messages[i];
    if (message?.role === "assistant_tool_calls") {
      return message.calls;
    }
  }
  return [];
}
